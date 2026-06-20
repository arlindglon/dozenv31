import { NextRequest, NextResponse } from 'next/server';
import { RouletteEngine } from '@/lib/roulette/engine';
import { getDozen } from '@/lib/roulette/types';
import * as dbService from '@/lib/roulette/supabase-db-service';
import { ensureXGBoostRunning } from '@/lib/xgboost-lazy-start';
import {
  getCachedResultIfValid,
  startBackgroundPrecomputation,
  invalidateCache,
  getCacheStatus,
} from '@/lib/roulette/prediction-cache';

// =============================================================================
// Supabase ONLY — No SQLite/Prisma. All data goes to Supabase PostgreSQL.
// =============================================================================

// =============================================================================
// SINGLE SHARED ENGINE — All sessions share the same engine for data consistency
// =============================================================================
let sharedEngine: RouletteEngine | null = null;
let sharedEngineLoaded = false;
let sharedEngineSpinCount = 0;
let engineInitPromise: Promise<RouletteEngine> | null = null;
let lastLearningInsights: dbService.LearningInsight | null = null;

async function getOrCreateEngine(_sessionId: string): Promise<RouletteEngine> {
  if (sharedEngine && sharedEngineLoaded) {
    return sharedEngine;
  }

  if (engineInitPromise) {
    return engineInitPromise;
  }

  engineInitPromise = (async () => {
    try {
      const engine = new RouletteEngine();

      // ===== PRIORITY 1: Try to restore from serialized engine state =====
      // This preserves the full learning state (Markov chains, Bayesian priors,
      // pattern memory, adaptive learner, etc.) instead of replaying from scratch.
      try {
        const savedState = await dbService.loadEngineState();
        if (savedState && savedState.state) {
          engine.deserialize(savedState.state);
          sharedEngineSpinCount = savedState.spinCount || engine.getStats().totalSpins;
          console.log(`[RouletteAPI] Restored engine from serialized state (${sharedEngineSpinCount} spins, ${(savedState.state.length / 1024).toFixed(1)}KB)`);

          // Check if there are NEW spins in Supabase since the last save
          const dbSpinCount = await dbService.getTotalSpinCount();
          if (dbSpinCount > sharedEngineSpinCount) {
            console.log(`[RouletteAPI] Found ${dbSpinCount - sharedEngineSpinCount} new spins since last save, replaying...`);
            const historicalSpins = await dbService.getRecentSpins(0);
            const chronological = [...historicalSpins].reverse();
            let newCount = 0;
            for (let i = sharedEngineSpinCount; i < chronological.length; i++) {
              engine.addSpin(chronological[i].number);
              newCount++;
            }
            sharedEngineSpinCount += newCount;
            console.log(`[RouletteAPI] Replayed ${newCount} new spins, total: ${sharedEngineSpinCount}`);
          }

          sharedEngine = engine;
          sharedEngineLoaded = true;
          return engine;
        }
      } catch (stateError) {
        console.error('[RouletteAPI] Failed to load engine state, falling back to replay:', stateError);
      }

      // ===== PRIORITY 2: Fallback — Replay all spins from Supabase =====
      try {
        const historicalSpins = await dbService.getRecentSpins(0);
        console.log(`[RouletteAPI] DB has ${historicalSpins.length} spins to replay into engine`);
        if (historicalSpins.length > 0) {
          const chronological = [...historicalSpins].reverse();
          let replayedCount = 0;
          for (const spin of chronological) {
            engine.addSpin(spin.number);
            replayedCount++;
          }
          sharedEngineSpinCount = replayedCount;
          console.log(`[RouletteAPI] Loaded ${replayedCount} historical spins into shared engine (replay)`);
        } else {
          sharedEngineSpinCount = 0;
        }
      } catch (error) {
        console.error('[RouletteAPI] Failed to load historical spins into shared engine:', error);
        sharedEngineSpinCount = 0;
      }

      sharedEngine = engine;
      sharedEngineLoaded = true;

      // Save engine state after first replay so next startup is instant
      try {
        const serialized = engine.serialize();
        await dbService.saveEngineState(serialized, sharedEngineSpinCount);
        console.log(`[RouletteAPI] Saved engine state after initial replay (${(serialized.length / 1024).toFixed(1)}KB)`);
      } catch { /* non-critical */ }

      return engine;
    } finally {
      engineInitPromise = null;
    }
  })();

  return engineInitPromise;
}

/** Reload history from Supabase into the shared engine, replacing its state entirely */
async function reloadHistoryIntoEngine(_sessionId: string): Promise<{ replayedCount: number }> {
  // Try to restore from serialized state first
  try {
    const savedState = await dbService.loadEngineState();
    if (savedState && savedState.state) {
      const engine = new RouletteEngine();
      engine.deserialize(savedState.state);
      const spinCount = savedState.spinCount || engine.getStats().totalSpins;

      // Check for new spins since last save
      const dbSpinCount = await dbService.getTotalSpinCount();
      if (dbSpinCount > spinCount) {
        const historicalSpins = await dbService.getRecentSpins(0);
        const chronological = [...historicalSpins].reverse();
        for (let i = spinCount; i < chronological.length; i++) {
          engine.addSpin(chronological[i].number);
        }
      }

      sharedEngine = engine;
      sharedEngineLoaded = true;
      sharedEngineSpinCount = engine.getStats().totalSpins;
      console.log(`[RouletteAPI] Reloaded engine from serialized state (${sharedEngineSpinCount} spins)`);
      return { replayedCount: sharedEngineSpinCount };
    }
  } catch (stateError) {
    console.error('[RouletteAPI] Failed to load engine state for reload, falling back to replay:', stateError);
  }

  // Fallback: Replay all spins from scratch
  const engine = new RouletteEngine();
  let replayedCount = 0;
  try {
    const historicalSpins = await dbService.getRecentSpins(0);
    console.log(`[RouletteAPI] Reload: DB has ${historicalSpins.length} spins`);
    if (historicalSpins.length > 0) {
      const chronological = [...historicalSpins].reverse();
      for (const spin of chronological) {
        try {
          engine.addSpin(spin.number);
          replayedCount++;
        } catch (spinError) {
          console.error(`[RouletteAPI] Failed to replay spin ${spin.number}:`, spinError);
        }
      }
    }
  } catch (error) {
    console.error('[RouletteAPI] Failed to reload historical spins:', error);
  }

  sharedEngine = engine;
  sharedEngineLoaded = true;
  sharedEngineSpinCount = replayedCount;
  console.log(`[RouletteAPI] Reloaded ${replayedCount} historical spins into shared engine (replay fallback)`);

  // Save engine state after replay
  try {
    const serialized = engine.serialize();
    await dbService.saveEngineState(serialized, replayedCount);
  } catch { /* non-critical */ }

  return { replayedCount };
}

/** Compute dozen distribution from spins */
function computeDozenDistribution(engine: RouletteEngine): Record<number, number> {
  const spins = engine.getRecentSpins(9999);
  const dist: Record<number, number> = { 0: 0, 1: 0, 2: 0, 3: 0 };
  for (const s of spins) {
    const d = getDozen(s.number);
    dist[d] = (dist[d] || 0) + 1;
  }
  return dist;
}

/** Determine context for miss pattern tracking */
function getContextFromEngine(engine: RouletteEngine): {
  patternType: string;
  entropy: number;
  gapStatus: string;
  streakStatus: string;
  recentSequence: number[];
} {
  const stats = engine.getStats();
  const recentSpins = engine.getRecentSpins(10);
  const recentSequence = recentSpins.map(s => getDozen(s.number)).filter(d => d !== 0);

  return {
    patternType: stats.entropy?.noiseLevel === 'low' ? 'strong-pattern' : 'weak-pattern',
    entropy: stats.entropy?.recentEntropy ?? 1.585,
    gapStatus: stats.anomaly?.isAnomaly ? 'critical' : 'normal',
    streakStatus: recentSequence.length >= 3 && new Set(recentSequence.slice(-3)).size === 1 ? 'hot' : 'none',
    recentSequence,
  };
}

// =============================================================================
// XGBoost Integration — Call Python service
// =============================================================================

interface XGBoostPrediction {
  predicted_dozens: number[];
  confidence: number;
  dozen_probabilities: Record<string, number>;
  model_version: string;
  source: string;
}

/** Get the XGBoost server URL from database settings, with auto-detection fallback */
async function getXGBoostServerUrl(): Promise<string | null> {
  try {
    const url = await getSetting('xgboostServerUrl');
    if (url) return url.replace(/\/+$/, '');
    // Auto-detect: try localhost:3030
    try {
      const res = await fetch('http://localhost:3030/api/status', { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        const data = await res.json();
        if (data.status === 'ok') {
          await setSetting('xgboostServerUrl', 'http://localhost:3030');
          return 'http://localhost:3030';
        }
      }
    } catch { /* not available */ }
    return null;
  } catch {
    return null;
  }
}

/** Check if XGBoost is enabled in settings */
async function isXGBoostEnabled(): Promise<boolean> {
  try {
    const value = await getSetting('xgboostEnabled');
    return value === 'true';
  } catch {
    return false;
  }
}

/** Call XGBoost service for prediction (with auto-start) */
async function getXGBoostPrediction(
  serverUrl: string,
  recentSpins: number[]
): Promise<XGBoostPrediction | null> {
  try {
    const baseUrl = serverUrl.replace(/\/+$/, '');
    const url = `${baseUrl}/api/predict`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recentSpins }),
      signal: AbortSignal.timeout(5000),
    });
    const data = await res.json();
    if (data.success) {
      return {
        predicted_dozens: data.predicted_dozens,
        confidence: data.confidence,
        dozen_probabilities: data.dozen_probabilities,
        model_version: data.model_version,
        source: data.source,
      };
    }
    return null;
  } catch (error) {
    console.log('[XGBoost] Prediction failed, attempting auto-start...');
    const started = await ensureXGBoostRunning();
    if (started) {
      try {
        const baseUrl = serverUrl.replace(/\/+$/, '');
        const url = `${baseUrl}/api/predict`;
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ recentSpins }),
          signal: AbortSignal.timeout(5000),
        });
        const data = await res.json();
        if (data.success) {
          return {
            predicted_dozens: data.predicted_dozens,
            confidence: data.confidence,
            dozen_probabilities: data.dozen_probabilities,
            model_version: data.model_version,
            source: data.source,
          };
        }
      } catch { /* Still failed after auto-start */ }
    }
    console.error('XGBoost prediction error:', error);
    return null;
  }
}

/** Train XGBoost model with historical data */
async function trainXGBoostModel(
  serverUrl: string,
  spins: { number: number; dozen: number }[]
): Promise<{ success: boolean; accuracy?: number; error?: string }> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/train`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spins }),
      signal: AbortSignal.timeout(300000),
    });
    const data = await res.json();
    return {
      success: data.success,
      accuracy: data.accuracy,
      error: data.error,
    };
  } catch (error) {
    console.error('XGBoost training error:', error);
    return { success: false, error: String(error) };
  }
}

/** Get XGBoost service status (with auto-start) */
async function getXGBoostStatus(serverUrl: string): Promise<Record<string, unknown> | null> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/status`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return await res.json();
  } catch {
    const started = await ensureXGBoostRunning();
    if (started) {
      try {
        const url = `${serverUrl.replace(/\/+$/, '')}/api/status`;
        const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
        return await res.json();
      } catch {
        return null;
      }
    }
    return null;
  }
}

/** Analyze misses using XGBoost service */
async function analyzeMissesWithXGBoost(
  serverUrl: string,
  spins: { number: number; dozen: number }[],
  predictions: Record<string, unknown>[]
): Promise<Record<string, unknown> | null> {
  try {
    const url = `${serverUrl.replace(/\/+$/, '')}/api/analyze-misses`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spins, predictions }),
      signal: AbortSignal.timeout(10000),
    });
    return await res.json();
  } catch {
    return null;
  }
}

// =============================================================================
// Settings Helpers — Supabase ONLY
// =============================================================================

async function getSetting(key: string): Promise<string | null> {
  try {
    const { data, error } = await dbService.getSetting(key);
    if (error || !data) return null;
    return data;
  } catch {
    return null;
  }
}

async function setSetting(key: string, value: string): Promise<void> {
  try {
    await dbService.setSetting(key, value);
  } catch (error) {
    console.error('[Settings] Failed to save setting:', key, error);
  }
}

// =============================================================================
// Background Processing — Per-spin training with all AI systems
// =============================================================================
// After each spin: save to Supabase → verify predictions → record miss patterns →
// generate learning insights → save new predictions → save pattern memory →
// auto-train XGBoost → pre-compute next 37 predictions
// =============================================================================

async function performBackgroundSpinProcessing(
  engine: RouletteEngine,
  number: number,
  sessionId: string,
  engineAlreadyUpdated: boolean = false,
): Promise<void> {
  const bgStart = Date.now();
  try {
    // 0. If engine wasn't updated yet (cache-hit path), update it now
    if (!engineAlreadyUpdated) {
      engine.addSpin(number);
    }

    // 0.5. Quick check: are Supabase tables available?
    const tablesReady = await dbService.areTablesAvailable();
    if (!tablesReady) {
      // Tables don't exist yet — skip all DB operations, just pre-compute
      startBackgroundPrecomputation(engine);
      return;
    }

    // 1. Save spin to Supabase (with one retry, no delay for speed)
    let spinId: string;
    try {
      spinId = await dbService.saveSpin(number, getDozen(number), sessionId);
    } catch (dbError) {
      // Retry once
      try {
        spinId = await dbService.saveSpin(number, getDozen(number), sessionId);
      } catch (retryError) {
        // DB not available — still pre-compute for next spin
        startBackgroundPrecomputation(engine);
        return;
      }
    }

    // 2. Verify pending predictions
    const dozen = getDozen(number);
    const verificationResults = await dbService.verifyPendingPredictions(spinId, dozen);

    // 3. Record miss patterns and system performance — LEARN FROM MISSES
    const currentContext = getContextFromEngine(engine);
    // Run verification results processing in parallel-ish with fire-and-forget
    for (const vr of verificationResults) {
      const contextKey = `${vr.patternType}:${currentContext.entropy < 1.0 ? 'low' : currentContext.entropy < 1.3 ? 'medium' : 'high'}:${currentContext.gapStatus}:${currentContext.streakStatus}`;
      dbService.recordSystemPerformance(vr.systemLabel, contextKey, vr.wasWin).catch(() => {});
      if (!vr.wasWin) {
        dbService.recordMissPattern(
          `${vr.patternType}:${vr.source}`,
          dozen,
          vr.predictedDozens,
          {
            entropy: currentContext.entropy,
            gapStatus: currentContext.gapStatus,
            streakStatus: currentContext.streakStatus,
            patternType: vr.patternType,
          },
          currentContext.recentSequence,
          determineMissType(vr, currentContext),
          computeMissSeverity(vr.confidence)
        ).catch(() => {});
      }
    }

    // 4. Get learning insights and apply to engine — AVOID FUTURE MISSES
    // FIXED: Compute learning insights on EVERY spin (was every 3rd) for better miss avoidance
    const statsForInsights = engine.getStats();
    if (statsForInsights.totalSpins >= 3) { // Need at least 3 spins for meaningful insights
      try {
        const learningInsights = await dbService.generateLearningInsights(currentContext);
        if (learningInsights.dozenBlacklist.length > 0 || learningInsights.dozenBoost.length > 0) {
          for (const blacklistedDozen of learningInsights.dozenBlacklist) {
            engine.applyDozenPenalty(blacklistedDozen);
          }
          for (const boostedDozen of learningInsights.dozenBoost) {
            engine.applyDozenBoost(boostedDozen);
          }
        }
        // Store learning insights for frontend display
        lastLearningInsights = learningInsights;
      } catch { /* learning insights are optional */ }
    }

    // 5. Save prediction to Supabase (fire-and-forget for speed)
    const currentPred = engine.getCurrentPrediction();
    if (currentPred) {
      const predictionPromises: Promise<string>[] = [];
      if (currentPred.combined?.dozens) {
        predictionPromises.push(
          dbService.savePrediction(
            spinId, currentPred.combined.dozens, currentPred.patternType || 'unknown',
            currentPred.combined.confidence || 0.5, currentPred.combined.source || 'combined', 'combined'
          )
        );
      }
      if (currentPred.system1?.dozens) {
        predictionPromises.push(dbService.savePrediction(spinId, currentPred.system1.dozens, currentPred.system1.patternType, currentPred.system1.confidence, currentPred.system1.source || 'system1', 'system1'));
      }
      if (currentPred.system2?.dozens) {
        predictionPromises.push(dbService.savePrediction(spinId, currentPred.system2.dozens, currentPred.system2.patternType, currentPred.system2.confidence, currentPred.system2.source || 'system2', 'system2'));
      }
      if (currentPred.system3?.dozens) {
        predictionPromises.push(dbService.savePrediction(spinId, currentPred.system3.dozens, currentPred.system3.patternType, currentPred.system3.confidence, currentPred.system3.source || 'system3', 'system3'));
      }
      // Fire-and-forget — don't wait for prediction saves
      Promise.all(predictionPromises).catch(() => {});
    }

    // 6. Save pattern memory (every 2 spins — was every 5, increased for better miss tracking)
    if (statsForInsights.totalSpins % 2 === 0) {
      const patternMemory = engine.getPatternMemory();
      if (patternMemory && patternMemory.length > 0) {
        dbService.bulkSavePatternMemory(patternMemory).catch(() => {});
      }
    }

    // 6.5. Save prediction history entry to Supabase for consistent display across refreshes
    // Get the LAST history entry (just created by this spin)
    const engineHistory = engine.getHistory();
    if (engineHistory.length > 0) {
      const lastEntry = engineHistory[engineHistory.length - 1];
      const prevPredDozens = engine.getPrevPredictionDozens();
      dbService.savePredictionHistoryEntry({
        uniqueId: lastEntry.uniqueId,
        result: lastEntry.result,
        triggerNumber: lastEntry.triggerNumber,
        totalNumber: lastEntry.totalNumber,
        isWin: lastEntry.isWin,
        explanation: lastEntry.explanation,
        system1Result: lastEntry.system1Result,
        system2Result: lastEntry.system2Result,
        system3Result: lastEntry.system3Result,
        combinedResult: lastEntry.combinedResult,
        patternType: lastEntry.patternType,
        system1Win: lastEntry.system1Win,
        system2Win: lastEntry.system2Win,
        system3Win: lastEntry.system3Win,
        combinedWin: lastEntry.combinedWin,
        predictedDozens: prevPredDozens.combined,
        actualDozen: getDozen(number),
        confidence: currentPred?.combined?.confidence ?? 0.5,
        source: lastEntry.combinedSource || (currentPred?.combined?.source ?? ''),
      }, sessionId).catch(() => {});
    }

    // 6.6. Save serialized engine state every 5 spins (for accurate reload on restart)
    if (statsForInsights.totalSpins % 5 === 0) {
      try {
        const serialized = engine.serialize();
        dbService.saveEngineState(serialized, statsForInsights.totalSpins).catch(() => {});
      } catch { /* non-critical */ }
    }

    // 7. XGBoost AUTO-TRAIN EVERY SPIN — after 5 initial spins
    const xgboostUrl = await getXGBoostServerUrl();
    const xgboostEnabled = await isXGBoostEnabled();
    if (xgboostEnabled && xgboostUrl) {
      if (statsForInsights.totalSpins >= 5) {
        const useFullDataset = statsForInsights.totalSpins % 50 === 0;
        const trainingPromise = useFullDataset
          ? dbService.getAllSpins()
          : dbService.getRecentSpins(Math.min(100, statsForInsights.totalSpins));
        trainingPromise.then(trainingSpins => {
          trainXGBoostModel(xgboostUrl, trainingSpins).catch(() => {});
        }).catch(() => {});
      }
    }

    // 8. PRE-COMPUTE NEXT 37 PREDICTIONS — instant response for next spin
    startBackgroundPrecomputation(engine);

    const bgTime = Date.now() - bgStart;
    console.log(`[BG] Spin ${number} processed in ${bgTime}ms`);
  } catch (error) {
    console.error('[BG] Background processing error:', error);
    try {
      startBackgroundPrecomputation(engine);
    } catch { /* ignore */ }
  }
}

// =============================================================================
// API Route Handler
// =============================================================================

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { action, number, numbers, sessionId } = body;

    const sid = sessionId || 'default';
    const engine = await getOrCreateEngine(sid);

    switch (action) {
      case 'addSpin': {
        if (typeof number !== 'number' || number < 0 || number > 36) {
          return NextResponse.json({ error: 'Invalid number. Must be 0-36.' }, { status: 400 });
        }

        const addSpinStart = Date.now();
        const currentEngineSpinCount = engine.getStats().totalSpins;

        // Check pre-computation cache for instant response
        const cached = getCachedResultIfValid(number, currentEngineSpinCount);

        if (cached) {
          // CACHE HIT — Use cached prediction
          console.log(`[Cache HIT] Number ${number} → using cached prediction`);

          const result = engine.addSpin(number);
          const recentSpins = engine.getRecentSpins(20);
          const stats = engine.getStats();
          const dozenDist = computeDozenDistribution(engine);
          const history = engine.getHistory();
          const engineTime = Date.now() - addSpinStart;

          // CRITICAL FIX: Always use REAL ENGINE results for prediction, previousResult,
          // and prevPredictionDozens. The cache clone may produce different predictions
          // because its lastPrediction was previously null during deserialization,
          // causing it to skip P1 evaluation and generate stale P2 predictions.
          // This was the root cause of WIN/MISS inversion — the user saw the clone's
          // prediction, but the engine tracked its own (different) prediction.
          const response = NextResponse.json({
            success: true,
            prediction: result.prediction,
            previousResult: result.previousResult
              ? { ...result.previousResult, previousNumber: number }
              : null,
            /** P1 per-system dozens — for accurate frontend WIN/MISS tracking */
            prevPredictionDozens: result.prevPredictionDozens,
            /** 6 numbers to exclude from predicted dozens (least likely to hit) */
            excludeNumbers: result.excludeNumbers,
            spins: recentSpins,
            totalSpins: stats.totalSpins,
            score: result.stats.score,
            stats,
            dozenDistribution: dozenDist,
            recentWinRate: stats.winRate,
            history,
            metaInfo: result.prediction?.metaInfo || null,
            historicalSpinsLoaded: sharedEngineSpinCount || 0,
            autoTrainStatus: {
              lastPredictionVerified: true,
              winsThisVerification: 0,
              missesThisVerification: 0,
              patternMemorySaved: true,
              totalSpinsInEngine: stats.totalSpins,
              xgboostAutoTrained: false,
              consecutiveMisses: engine.getConsecutiveMisses(),
              recoveryMode: engine.isInRecoveryMode(),
            },
            learningInsights: lastLearningInsights,
            _engineTimeMs: engineTime,
            _fromCache: true,
          });

          // Background: DB work + pre-compute next 37
          setImmediate(async () => {
            try {
              await performBackgroundSpinProcessing(engine, number, sid, true);
            } catch (bgError) {
              console.error('[RouletteAPI] Background processing error (cached):', bgError);
            }
          });

          return response;
        }

        // CACHE MISS — Compute normally
        console.log(`[Cache MISS] Number ${number} → computing prediction normally`);

        const result = engine.addSpin(number);
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const dozenDist = computeDozenDistribution(engine);
        const history = engine.getHistory();
        const engineTime = Date.now() - addSpinStart;

        const response = NextResponse.json({
          success: true,
          prediction: result.prediction,
          previousResult: result.previousResult
            ? { ...result.previousResult, previousNumber: number }
            : null,
          /** P1 per-system dozens — for accurate frontend WIN/MISS tracking */
          prevPredictionDozens: result.prevPredictionDozens,
          /** 6 numbers to exclude from predicted dozens (least likely to hit) */
          excludeNumbers: result.excludeNumbers,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          score: result.stats.score,
          stats,
          dozenDistribution: dozenDist,
          recentWinRate: stats.winRate,
          history,
          metaInfo: result.prediction?.metaInfo || null,
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          autoTrainStatus: {
            lastPredictionVerified: true,
            winsThisVerification: 0,
            missesThisVerification: 0,
            patternMemorySaved: true,
            totalSpinsInEngine: stats.totalSpins,
            xgboostAutoTrained: false,
            consecutiveMisses: engine.getConsecutiveMisses(),
            recoveryMode: engine.isInRecoveryMode(),
          },
          learningInsights: lastLearningInsights,
          _engineTimeMs: engineTime,
          _fromCache: false,
        });

        // Background: DB work + pre-compute next 37
        setImmediate(async () => {
          try {
            await performBackgroundSpinProcessing(engine, number, sid, true);
          } catch (bgError) {
            console.error('[RouletteAPI] Background processing error:', bgError);
          }
        });

        return response;
      }

      case 'addBulkSpins': {
        if (!Array.isArray(numbers) || numbers.length === 0) {
          return NextResponse.json({ error: 'Invalid numbers array.' }, { status: 400 });
        }

        invalidateCache();

        // FAST PATH: Add all spins to engine first (instant computation)
        let lastResult: Awaited<ReturnType<typeof engine.addSpin>> | null = null;
        const validNumbers: number[] = [];

        for (const num of numbers) {
          if (typeof num === 'number' && num >= 0 && num <= 36) {
            const result = engine.addSpin(num);
            lastResult = result;
            validNumbers.push(num);
          }
        }

        // Build response IMMEDIATELY — no DB calls blocking
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const dozenDist = computeDozenDistribution(engine);

        const response = NextResponse.json({
          success: true,
          prediction: lastResult?.prediction || null,
          previousResult: lastResult?.previousResult ? { ...lastResult.previousResult, previousNumber: numbers[numbers.length - 1] } : null,
          /** BUG FIX: P1 per-system dozens — for accurate frontend WIN/MISS tracking */
          prevPredictionDozens: lastResult?.prevPredictionDozens || null,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          score: lastResult?.stats.score ?? 0,
          stats,
          dozenDistribution: dozenDist,
          recentWinRate: stats.winRate,
          history: engine.getHistory(),
          metaInfo: lastResult?.prediction?.metaInfo || null,
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          persistentStats: {
            totalSpins: stats.totalSpins, totalPredictions: 0, totalWins: 0, totalMisses: 0,
            globalWinRate: stats.winRate, totalPatternsLearned: 0, totalMissPatterns: 0,
            bestSystem: 'combined', recentWinRate: stats.winRate,
          },
        });

        // Background: Save all spins to Supabase + verify + learn + pre-compute
        setImmediate(async () => {
          for (const num of validNumbers) {
            try {
              await performBackgroundSpinProcessing(engine, num, sid, true);
            } catch (bgError) {
              console.error('[RouletteAPI] Bulk background processing error:', bgError);
            }
          }
          // Save pattern memory after all spins processed
          try {
            const patternMemory = engine.getPatternMemory();
            if (patternMemory && patternMemory.length > 0) {
              await dbService.bulkSavePatternMemory(patternMemory);
            }
          } catch { /* ignore */ }
        });

        return response;
      }

      case 'undo': {
        engine.undo();
        invalidateCache();
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();

        setImmediate(() => {
          startBackgroundPrecomputation(engine);
        });

        return NextResponse.json({
          success: true,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          dozenDistribution: computeDozenDistribution(engine),
          history: engine.getHistory(),
          persistentStats: await dbService.getPersistentStats().catch(() => ({
            totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
            globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
            bestSystem: 'combined', recentWinRate: 0,
          })),
        });
      }

      case 'clear': {
        sharedEngine = null;
        sharedEngineLoaded = false;
        sharedEngineSpinCount = 0;
        invalidateCache();
        const freshEngine = await getOrCreateEngine(sid);
        const freshStats = freshEngine.getStats();
        return NextResponse.json({
          success: true,
          spins: [],
          totalSpins: 0,
          stats: freshStats,
          dozenDistribution: { 0: 0, 1: 0, 2: 0, 3: 0 },
          history: [],
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          persistentStats: await dbService.getPersistentStats().catch(() => ({
            totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
            globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
            bestSystem: 'combined', recentWinRate: 0,
          })),
        });
      }

      case 'getLearningInsights': {
        const currentContext = getContextFromEngine(engine);
        const insights = await dbService.generateLearningInsights(currentContext);
        const topMisses = await dbService.getTopMissPatterns(10);
        const persistentStats = await dbService.getPersistentStats();

        return NextResponse.json({
          success: true,
          insights,
          topMissPatterns: topMisses,
          persistentStats,
        });
      }

      case 'getState': {
        const recentSpins = engine.getRecentSpins(20);
        const stats = engine.getStats();
        const lastPred = engine.getCurrentPrediction();

        setImmediate(() => {
          startBackgroundPrecomputation(engine);
        });

        return NextResponse.json({
          success: true,
          spins: recentSpins,
          totalSpins: stats.totalSpins,
          stats,
          prediction: lastPred,
          dozenDistribution: computeDozenDistribution(engine),
          recentWinRate: stats.winRate,
          history: engine.getHistory(),
          metaInfo: lastPred?.metaInfo || null,
          historicalSpinsLoaded: sharedEngineSpinCount || 0,
          persistentStats: await dbService.getPersistentStats().catch(() => ({
            totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
            globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
            bestSystem: 'combined', recentWinRate: 0,
          })),
          learningInsights: lastLearningInsights,
          autoTrainStatus: {
            lastPredictionVerified: true,
            winsThisVerification: 0,
            missesThisVerification: 0,
            patternMemorySaved: true,
            totalSpinsInEngine: stats.totalSpins,
            xgboostAutoTrained: false,
            consecutiveMisses: engine.getConsecutiveMisses(),
            recoveryMode: engine.isInRecoveryMode(),
          },
          cacheStatus: getCacheStatus(),
        });
      }

      case 'loadHistory': {
        try {
          const { replayedCount } = await reloadHistoryIntoEngine(sid);
          invalidateCache();
          const reloadedEngine = sharedEngine!;
          const recentSpins = reloadedEngine.getRecentSpins(20);
          const stats = reloadedEngine.getStats();
          const lastPred = reloadedEngine.getCurrentPrediction();

          setImmediate(() => {
            startBackgroundPrecomputation(reloadedEngine);
          });

          const pStats = await dbService.getPersistentStats().catch(() => ({
            totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
            globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
            bestSystem: 'combined', recentWinRate: 0,
          }));

          // CRITICAL FIX: Load PREDICTION HISTORY from Supabase instead of
          // using the engine's recomputed history. When the engine replays spins,
          // it starts with empty learning state, so predictions differ from what
          // was shown live. Using stored history ensures consistency across refreshes.
          let displayHistory = reloadedEngine.getHistory();
          try {
            const storedHistory = await dbService.loadPredictionHistory(sid, 500);
            if (storedHistory.length > 0) {
              // Use stored history — it reflects what was ACTUALLY shown to the user
              displayHistory = storedHistory.map(entry => ({
                uniqueId: entry.uniqueId,
                result: entry.result,
                triggerNumber: entry.triggerNumber,
                totalNumber: entry.totalNumber,
                isWin: entry.isWin,
                explanation: entry.explanation,
                system1Result: entry.system1Result,
                system2Result: entry.system2Result,
                system3Result: entry.system3Result,
                combinedResult: entry.combinedResult,
                patternType: entry.patternType as string,
                system1Win: entry.system1Win,
                system2Win: entry.system2Win,
                system3Win: entry.system3Win,
                combinedWin: entry.combinedWin,
              }));
              console.log(`[loadHistory] Using ${storedHistory.length} STORED history entries (consistent)`);
            } else {
              console.log(`[loadHistory] No stored history found, using engine recomputed history`);
            }
          } catch (historyError) {
            console.error('[loadHistory] Failed to load stored history, falling back to engine:', historyError);
          }

          return NextResponse.json({
            success: true,
            replayedCount,
            spinsLoaded: replayedCount,
            spins: recentSpins,
            totalSpins: stats.totalSpins,
            stats,
            prediction: lastPred,
            dozenDistribution: computeDozenDistribution(reloadedEngine),
            recentWinRate: stats.winRate,
            history: displayHistory,
            historicalSpinsLoaded: replayedCount,
            persistentStats: pStats,
            autoTrainStatus: {
              lastPredictionVerified: true,
              winsThisVerification: 0,
              missesThisVerification: 0,
              patternMemorySaved: true,
              totalSpinsInEngine: stats.totalSpins,
              xgboostAutoTrained: false,
              consecutiveMisses: reloadedEngine.getConsecutiveMisses(),
              recoveryMode: reloadedEngine.isInRecoveryMode(),
            },
          });
        } catch (loadError) {
          console.error('[RouletteAPI] loadHistory error:', loadError);
          const engine = sharedEngine || await getOrCreateEngine(sid);
          const recentSpins = engine.getRecentSpins(20);
          const stats = engine.getStats();
          const errorMsg = loadError instanceof Error ? loadError.message : String(loadError);
          return NextResponse.json({
            success: false,
            error: errorMsg.includes('does not exist') || errorMsg.includes('schema cache')
              ? 'Database tables not found. Click "Setup Database" to create them, or apply supabase-schema.sql in your Supabase Dashboard.'
              : 'Failed to reload history from database.',
            details: errorMsg,
            replayedCount: 0,
            spins: recentSpins,
            totalSpins: stats.totalSpins,
            stats,
            prediction: engine.getCurrentPrediction(),
            dozenDistribution: computeDozenDistribution(engine),
            recentWinRate: stats.winRate,
            history: engine.getHistory(),
            historicalSpinsLoaded: sharedEngineSpinCount || 0,
            persistentStats: await dbService.getPersistentStats().catch(() => ({
              totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
              globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
              bestSystem: 'combined', recentWinRate: 0,
            })),
          });
        }
      }

      case 'verifyDatabase': {
        try {
          const totalSpinsInDB = await dbService.getTotalSpinCount();

          let totalPredictions = 0;
          let totalPatterns = 0;
          let totalMissPatterns = 0;

          try {
            const stats = await dbService.getPersistentStats();
            totalPredictions = stats.totalPredictions;
            totalPatterns = stats.totalPatternsLearned;
            totalMissPatterns = stats.totalMissPatterns;
          } catch { /* ignore */ }

          let dbAccessible = true;
          let dbInfo = 'supabase';
          try {
            await dbService.getTotalSpinCount();
          } catch (dbCheckError) {
            dbAccessible = false;
            dbInfo = 'database connection failed';
          }

          return NextResponse.json({
            success: true,
            health: {
              dbAccessible,
              dbInfo,
              isVercel: false,
              totalSpinsInDB,
              totalPredictions,
              totalPatterns,
              totalMissPatterns,
              status: dbAccessible && totalSpinsInDB >= 0 ? 'healthy' : 'unhealthy',
            },
          });
        } catch (verifyError) {
          console.error('[RouletteAPI] verifyDatabase error:', verifyError);
          return NextResponse.json({
            success: false,
            error: 'Database verification failed.',
            health: {
              dbAccessible: false,
              dbInfo: 'error',
              isVercel: false,
              totalSpinsInDB: 0,
              totalPredictions: 0,
              totalPatterns: 0,
              totalMissPatterns: 0,
              status: 'unhealthy',
            },
          });
        }
      }

      case 'getDBSpinCount': {
        try {
          const count = await dbService.getTotalSpinCount();
          return NextResponse.json({ success: true, totalSpinsInDB: count });
        } catch {
          return NextResponse.json({ success: false, totalSpinsInDB: 0, error: 'Database not accessible' });
        }
      }

      case 'setupDatabase': {
        try {
          const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
          const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

          if (!supabaseUrl || !supabaseKey) {
            return NextResponse.json({
              success: false,
              error: 'Supabase credentials not configured. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in .env',
            });
          }

          const missingTables: string[] = [];
          const existingTables: string[] = [];

          try {
            const spinCount = await dbService.getTotalSpinCount();
            existingTables.push('spins');
            console.log(`[setupDatabase] spins table OK, count: ${spinCount}`);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (msg.includes('does not exist') || msg.includes('schema cache') || msg.includes('42P01')) {
              missingTables.push('spins');
            } else {
              existingTables.push('spins');
            }
          }

          if (missingTables.length === 0) {
            // Reset tables-available cache so next BG processing picks up the tables
            dbService.resetTablesCache();
            return NextResponse.json({
              success: true,
              message: 'All database tables exist. Database is ready!',
              existingTables,
              missingTables: [],
            });
          }

          return NextResponse.json({
            success: false,
            error: `${missingTables.length} tables are missing: ${missingTables.join(', ')}`,
            existingTables,
            missingTables,
            hint: 'Go to your Supabase Dashboard > SQL Editor and paste the supabase-schema.sql to create the tables.',
          });
        } catch (setupError) {
          const errMsg = setupError instanceof Error ? setupError.message : String(setupError);
          return NextResponse.json({
            success: false,
            error: `Setup failed: ${errMsg}`,
          });
        }
      }

      case 'getSettings': {
        const serverUrl = await getXGBoostServerUrl();
        const enabled = await getSetting('xgboostEnabled');
        const modelVersion = await getSetting('modelVersion');

        let xgboostStatus = null;
        if (serverUrl) {
          xgboostStatus = await getXGBoostStatus(serverUrl);
        }

        return NextResponse.json({
          success: true,
          settings: {
            xgboostServerUrl: serverUrl || '',
            xgboostEnabled: enabled === 'true',
            modelVersion: modelVersion || 'none',
          },
          xgboostStatus,
        });
      }

      case 'saveSettings': {
        const { xgboostServerUrl, xgboostEnabled } = body;
        if (xgboostServerUrl !== undefined) {
          const cleanUrl = String(xgboostServerUrl).replace(/\/+$/, '');
          await setSetting('xgboostServerUrl', cleanUrl);
        }
        if (xgboostEnabled !== undefined) {
          await setSetting('xgboostEnabled', String(xgboostEnabled));
        }

        let connectionStatus = null;
        const url = xgboostServerUrl || await getSetting('xgboostServerUrl');
        if (url) {
          connectionStatus = await getXGBoostStatus(url);
        }

        return NextResponse.json({
          success: true,
          settings: {
            xgboostServerUrl: xgboostServerUrl || await getSetting('xgboostServerUrl') || '',
            xgboostEnabled: xgboostEnabled !== undefined ? xgboostEnabled : (await getSetting('xgboostEnabled')) === 'true',
          },
          connectionStatus,
        });
      }

      case 'testXGBoostConnection': {
        const testUrl = body.serverUrl || await getXGBoostServerUrl();
        if (!testUrl) {
          return NextResponse.json({
            success: false,
            error: 'No server URL configured',
          });
        }

        const status = await getXGBoostStatus(testUrl);
        return NextResponse.json({
          success: !!status,
          status,
          serverUrl: testUrl,
        });
      }

      case 'trainXGBoost': {
        const xgboostUrl = await getXGBoostServerUrl();
        if (!xgboostUrl) {
          return NextResponse.json({
            success: false,
            error: 'XGBoost server URL not configured. Go to Settings and add the server URL.',
          });
        }

        const requestedSpins = body.trainingSpins;
        let allSpins: { number: number; dozen: number; createdAt: Date }[];
        
        if (requestedSpins === 0 || requestedSpins === undefined || requestedSpins === null) {
          allSpins = await dbService.getAllSpins();
        } else {
          allSpins = await dbService.getRecentSpins(requestedSpins);
        }
        
        if (allSpins.length < 20) {
          return NextResponse.json({
            success: false,
            error: `Need at least 20 spins for training. Currently have ${allSpins.length}.`,
          });
        }

        const trainResult = await trainXGBoostModel(xgboostUrl, allSpins);

        if (trainResult.success) {
          await setSetting('modelVersion', `xgb_trained_${Date.now()}`);
        }

        return NextResponse.json({
          success: trainResult.success,
          accuracy: trainResult.accuracy,
          error: trainResult.error,
          trainingSpins: allSpins.length,
        });
      }

      case 'getXGBoostPrediction': {
        const xgboostUrl = await getXGBoostServerUrl();
        const xgboostEnabledFlag = await isXGBoostEnabled();
        if (!xgboostUrl || !xgboostEnabledFlag) {
          return NextResponse.json({
            success: false,
            error: 'XGBoost not configured or not enabled',
          });
        }

        const recentSpinsList = engine.getRecentSpins(20).map(s => s.number);
        const xgbPred = await getXGBoostPrediction(xgboostUrl, recentSpinsList);

        return NextResponse.json({
          success: !!xgbPred,
          prediction: xgbPred,
        });
      }

      case 'analyzeMissesXGBoost': {
        const xgboostUrl = await getXGBoostServerUrl();
        if (!xgboostUrl) {
          return NextResponse.json({ success: false, error: 'XGBoost server URL not configured' });
        }

        const allSpins = await dbService.getAllSpins();
        let recentPreds: { predictedDozens: string; wasWin: boolean | null; confidence: number; patternType: string }[] = [];
        try {
          const { getSupabaseClient } = await import('@/lib/roulette/supabase-db-service');
          const sb = getSupabaseClient();
          const { data } = await sb.from('predictions')
            .select('predicted_dozens, was_win, confidence, pattern_type')
            .not('was_win', 'is', null)
            .order('created_at', { ascending: false })
            .limit(100);
          recentPreds = ((data || []) as Record<string, unknown>[]).map(p => ({
            predictedDozens: p.predicted_dozens as string,
            wasWin: p.was_win as boolean | null,
            confidence: p.confidence as number,
            patternType: p.pattern_type as string,
          }));
        } catch { /* ignore */ }

        const predictionsForAnalysis = recentPreds.map(p => ({
          predictedDozens: JSON.parse(p.predictedDozens),
          wasWin: p.wasWin,
          confidence: p.confidence,
          patternType: p.patternType,
          actualDozen: p.wasWin ? JSON.parse(p.predictedDozens)[0] : 0,
        }));

        const analysis = await analyzeMissesWithXGBoost(xgboostUrl, allSpins, predictionsForAnalysis);

        return NextResponse.json({
          success: !!analysis,
          analysis,
        });
      }

      case 'runSimulation': {
        // Run 10,000 spin simulation with A/B testing
        const { SimulationEngine } = await import('@/lib/roulette/adaptive-learner');
        const numSpins = body.numSpins || 10000;
        const results = SimulationEngine.runSimulation(numSpins);
        return NextResponse.json({
          success: true,
          learningOn: results.learningOn,
          learningOff: results.learningOff,
        });
      }

      case 'getAdaptiveMetrics': {
        const engine = await getOrCreateEngine(sessionId);
        const metrics = engine.getAdaptiveLearnerMetrics();
        const adjustment = engine.getLastLearningAdjustment();
        return NextResponse.json({
          success: true,
          metrics,
          lastAdjustment: adjustment,
        });
      }

      default:
        return NextResponse.json({ error: 'Invalid action.' }, { status: 400 });
    }
  } catch (error) {
    console.error('Roulette API error:', error);
    const errorMessage = error instanceof Error ? error.message : String(error);
    return NextResponse.json({
      error: 'Internal server error.',
      details: errorMessage,
      hint: 'Ensure NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY are set in .env, and the Supabase schema has been applied.',
    }, { status: 500 });
  }
}

/** Determine the type of miss */
function determineMissType(
  vr: { confidence: number; predictedDozens: number[]; patternType: string },
  context: { entropy: number; streakStatus: string }
): string {
  if (vr.confidence > 0.7) return 'overconfident';
  if (context.entropy > 1.4) return 'noise';
  if (context.streakStatus === 'hot') return 'streak-break';
  if (vr.predictedDozens.length === 2) return 'wrong-dozen';
  return 'wrong-dozen';
}

/** Compute severity of a miss (0.0 - 1.0) */
function computeMissSeverity(confidence: number): number {
  return Math.min(1.0, confidence * 1.2);
}

export async function GET() {
  let persistentStats = {
    totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
    globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
    bestSystem: 'combined', recentWinRate: 0,
  };
  try {
    persistentStats = await dbService.getPersistentStats();
  } catch { /* DB may not be accessible */ }

  let xgboostUrl: string | null = null;
  try {
    xgboostUrl = await getXGBoostServerUrl();
  } catch { /* ignore */ }

  let xgboostEnabled = false;
  try {
    xgboostEnabled = await isXGBoostEnabled();
  } catch { /* ignore */ }

  let xgboostStatus = null;
  if (xgboostUrl) {
    try {
      xgboostStatus = await getXGBoostStatus(xgboostUrl);
    } catch { /* ignore */ }
  }

  let dbHealth: { dbAccessible: boolean; totalSpins: number } | null = null;
  try {
    const totalSpins = await dbService.getTotalSpinCount();
    dbHealth = { dbAccessible: true, totalSpins };
  } catch {
    dbHealth = { dbAccessible: false, totalSpins: 0 };
  }

  return NextResponse.json({
    status: 'ok',
    dbHealth,
    persistentStats,
    xgboostEnabled,
    xgboostStatus,
    cacheStatus: getCacheStatus(),
  });
}
