// =============================================================================
// Supabase Database Service — Vercel-compatible persistence
// =============================================================================
// This service replaces the Prisma/SQLite db-service on Vercel.
// It uses the Supabase REST API (via @supabase/supabase-js) to store data
// in PostgreSQL, which is Vercel-compatible (no local filesystem needed).
//
// IMPORTANT: Table and column names use snake_case to match the actual
// Supabase PostgreSQL schema. PostgreSQL unquoted identifiers are lowercased,
// and the tables were created with snake_case naming convention.
// =============================================================================

import { createClient, SupabaseClient } from '@supabase/supabase-js';

// =============================================================================
// Supabase Client Singleton
// =============================================================================

let supabaseClient: SupabaseClient | null = null;

// Cache whether tables exist to avoid hammering Supabase when tables are missing
let tablesAvailable: boolean | null = null;
let tablesCheckTime = 0;
const TABLES_CHECK_INTERVAL = 30000; // Re-check every 30 seconds

function getSupabase(): SupabaseClient {
  if (supabaseClient) return supabaseClient;

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    throw new Error('Supabase credentials not configured. Set NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY in .env');
  }

  supabaseClient = createClient(supabaseUrl, supabaseKey, {
    db: { schema: 'public' },
    global: {
      headers: {},
    },
  });
  return supabaseClient;
}

/** Check if Supabase tables are available (cached for 30s) */
export async function areTablesAvailable(): Promise<boolean> {
  const now = Date.now();
  if (tablesAvailable !== null && (now - tablesCheckTime) < TABLES_CHECK_INTERVAL) {
    return tablesAvailable;
  }
  try {
    const sb = getSupabase();
    const { error } = await sb.from('spins').select('id').limit(1).abortSignal(AbortSignal.timeout(5000));
    if (error && (error.message.includes('does not exist') || error.message.includes('schema cache') || error.code === '42P01')) {
      tablesAvailable = false;
      tablesCheckTime = now;
      return false;
    }
    tablesAvailable = true;
    tablesCheckTime = now;
    return true;
  } catch {
    tablesAvailable = false;
    tablesCheckTime = now;
    return false;
  }
}

/** Reset the tables-available cache (call after setupDatabase) */
export function resetTablesCache(): void {
  tablesAvailable = null;
  tablesCheckTime = 0;
}

/** Export the client getter for external use */
export function getSupabaseClient(): SupabaseClient {
  return getSupabase();
}

// =============================================================================
// Types (same as db-service.ts)
// =============================================================================

export interface MissPatternInfo {
  patternKey: string;
  actualDozen: number;
  predictedDozens: number[];
  contextSnapshot: {
    entropy: number;
    gapStatus: string;
    streakStatus: string;
    patternType: string;
  };
  spinSequence: number[];
  missType: string;
  severity: number;
  occurrenceCount: number;
}

export interface LearningInsight {
  totalPatterns: number;
  totalMissPatterns: number;
  topMissPatterns: MissPatternInfo[];
  preventionRules: PreventionRule[];
  confidenceAdjustment: number;
  dozenBlacklist: number[];
  dozenBoost: number[];
}

export interface PreventionRule {
  condition: string;
  action: string;
  confidence: number;
  source: string;
}

// =============================================================================
// Spin Storage — Table: spins
// =============================================================================

export async function saveSpin(number: number, dozen: number, sessionId: string): Promise<string> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('spins')
    .insert({ number, dozen, session_id: sessionId })
    .select('id')
    .single()
    .abortSignal(AbortSignal.timeout(10000));

  if (error) {
    // Mark tables as unavailable if schema error
    if (error.message.includes('does not exist') || error.message.includes('schema cache') || error.code === '42P01') {
      tablesAvailable = false;
      tablesCheckTime = Date.now();
    }
    throw new Error(`Supabase saveSpin error: ${error.message}`);
  }
  return data.id;
}

export async function getRecentSpins(limit: number = 100): Promise<{ number: number; dozen: number; createdAt: Date }[]> {
  try {
    const sb = getSupabase();

    // If a specific limit is requested, use a simple query
    if (limit && limit > 0) {
      const { data, error } = await sb
        .from('spins')
        .select('number, dozen, created_at')
        .order('created_at', { ascending: false })
        .limit(limit);

      if (error) {
        if (error.message.includes('does not exist') || error.message.includes('schema cache') || error.code === '42P01') {
          console.warn('[Supabase] spins table does not exist yet.');
          return [];
        }
        throw new Error(`Supabase getRecentSpins error: ${error.message}`);
      }
      return (data || []).map((s: { number: number; dozen: number; created_at: string }) => ({
        number: s.number,
        dozen: s.dozen,
        createdAt: new Date(s.created_at),
      }));
    }

    // 0 = no limit (load ALL spins) — use pagination to bypass Supabase's 1000-row default
    const allSpins: { number: number; dozen: number; createdAt: Date }[] = [];
    const PAGE_SIZE = 1000;
    let offset = 0;
    let hasMore = true;

    while (hasMore) {
      const { data, error } = await sb
        .from('spins')
        .select('number, dozen, created_at')
        .order('created_at', { ascending: false })
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) {
        if (error.message.includes('does not exist') || error.message.includes('schema cache') || error.code === '42P01') {
          console.warn('[Supabase] spins table does not exist yet.');
          return [];
        }
        throw new Error(`Supabase getRecentSpins (paginated) error at offset ${offset}: ${error.message}`);
      }

      const page = (data || []).map((s: { number: number; dozen: number; created_at: string }) => ({
        number: s.number,
        dozen: s.dozen,
        createdAt: new Date(s.created_at),
      }));

      allSpins.push(...page);

      if (page.length < PAGE_SIZE) {
        hasMore = false; // Last page — fewer than PAGE_SIZE results
      } else {
        offset += PAGE_SIZE;
      }
    }

    console.log(`[Supabase] getRecentSpins(ALL): loaded ${allSpins.length} spins via pagination`);
    return allSpins;
  } catch (err) {
    if (err instanceof Error && (err.message.includes('credentials not configured') || err.message.includes('does not exist') || err.message.includes('schema cache'))) {
      return [];
    }
    throw err;
  }
}

export async function getAllSpins(): Promise<{ number: number; dozen: number; createdAt: Date }[]> {
  const sb = getSupabase();

  // Use pagination to bypass Supabase's 1000-row default limit
  const allSpins: { number: number; dozen: number; createdAt: Date }[] = [];
  const PAGE_SIZE = 1000;
  let offset = 0;
  let hasMore = true;

  while (hasMore) {
    const { data, error } = await sb
      .from('spins')
      .select('number, dozen, created_at')
      .order('created_at', { ascending: false })
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) throw new Error(`Supabase getAllSpins (paginated) error at offset ${offset}: ${error.message}`);

    const page = (data || []).map((s: { number: number; dozen: number; created_at: string }) => ({
      number: s.number,
      dozen: s.dozen,
      createdAt: new Date(s.created_at),
    }));

    allSpins.push(...page);

    if (page.length < PAGE_SIZE) {
      hasMore = false;
    } else {
      offset += PAGE_SIZE;
    }
  }

  console.log(`[Supabase] getAllSpins: loaded ${allSpins.length} spins via pagination`);
  return allSpins;
}

export async function getTotalSpinCount(): Promise<number> {
  try {
    const sb = getSupabase();
    const { count, error } = await sb
      .from('spins')
      .select('*', { count: 'exact', head: true });

    if (error) {
      if (error.message.includes('does not exist') || error.message.includes('schema cache') || error.code === '42P01') {
        return 0;
      }
      throw new Error(`Supabase getTotalSpinCount error: ${error.message}`);
    }
    return count || 0;
  } catch (err) {
    if (err instanceof Error && (err.message.includes('credentials not configured') || err.message.includes('does not exist') || err.message.includes('schema cache'))) {
      return 0;
    }
    throw err;
  }
}

// =============================================================================
// Prediction Storage & Verification — Table: predictions
// =============================================================================

export async function savePrediction(
  triggerSpinId: string,
  predictedDozens: number[],
  patternType: string,
  confidence: number,
  source: string,
  systemLabel: string,
): Promise<string> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('predictions')
    .insert({
      spin_id: triggerSpinId,
      predicted_dozens: JSON.stringify(predictedDozens),
      pattern_type: patternType,
      confidence,
      source,
      system_label: systemLabel,
    })
    .select('id')
    .single();

  if (error) throw new Error(`Supabase savePrediction error: ${error.message}`);
  return data.id;
}

export async function verifyPendingPredictions(
  verifyingSpinId: string,
  actualDozen: number
): Promise<{ predictionId: string; wasWin: boolean; patternType: string; predictedDozens: number[]; source: string; systemLabel: string; confidence: number }[]> {
  const sb = getSupabase();

  // Get all pending predictions (was_win IS NULL) — limit to recent 50 for speed
  const { data: pending, error: fetchError } = await sb
    .from('predictions')
    .select('*')
    .is('was_win', null)
    .order('created_at', { ascending: true })
    .limit(50)
    .abortSignal(AbortSignal.timeout(10000));

  if (fetchError) {
    if (fetchError.message.includes('does not exist') || fetchError.message.includes('schema cache') || fetchError.code === '42P01') {
      return []; // Tables don't exist yet — return empty
    }
    throw new Error(`Supabase verifyPendingPredictions error: ${fetchError.message}`);
  }

  const results: { predictionId: string; wasWin: boolean; patternType: string; predictedDozens: number[]; source: string; systemLabel: string; confidence: number }[] = [];

  for (const pred of (pending || [])) {
    const predictedDozens: number[] = JSON.parse(pred.predicted_dozens);
    const wasWin = predictedDozens.includes(actualDozen);

    const { error: updateError } = await sb
      .from('predictions')
      .update({
        was_win: wasWin,
        verified_at: new Date().toISOString(),
        verified_by_spin_id: verifyingSpinId,
      })
      .eq('id', pred.id);

    if (updateError) {
      console.error('Failed to verify prediction:', updateError);
      continue;
    }

    results.push({
      predictionId: pred.id,
      wasWin,
      patternType: pred.pattern_type,
      predictedDozens,
      source: pred.source,
      systemLabel: pred.system_label,
      confidence: pred.confidence,
    });
  }

  return results;
}

// =============================================================================
// Pattern Memory Persistence — Table: pattern_memory
// =============================================================================

export interface PatternMemoryData {
  patternKey: string;
  predictedDozens: number[];
  hitCount: number;
  missCount: number;
  weight: number;
  emaWeight: number;
  bayesianPrior: number;
  bayesianPosterior: number;
}

export async function savePatternMemory(data: PatternMemoryData): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb
    .from('pattern_memory')
    .upsert({
      pattern_key: data.patternKey,
      predicted_dozens: JSON.stringify(data.predictedDozens),
      hit_count: data.hitCount,
      miss_count: data.missCount,
      weight: data.weight,
      ema_weight: data.emaWeight,
      bayesian_prior: data.bayesianPrior,
      bayesian_posterior: data.bayesianPosterior,
      last_seen_at: new Date().toISOString(),
    }, { onConflict: 'pattern_key' });

  if (error) throw new Error(`Supabase savePatternMemory error: ${error.message}`);
}

export async function loadAllPatternMemory(): Promise<PatternMemoryData[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('pattern_memory')
    .select('*');

  if (error) throw new Error(`Supabase loadAllPatternMemory error: ${error.message}`);
  return (data || []).map((r: Record<string, unknown>) => ({
    patternKey: r.pattern_key as string,
    predictedDozens: JSON.parse(r.predicted_dozens as string),
    hitCount: r.hit_count as number,
    missCount: r.miss_count as number,
    weight: r.weight as number,
    emaWeight: r.ema_weight as number,
    bayesianPrior: r.bayesian_prior as number,
    bayesianPosterior: r.bayesian_posterior as number,
  }));
}

export async function getPatternWeight(patternKey: string): Promise<number | null> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('pattern_memory')
    .select('ema_weight')
    .eq('pattern_key', patternKey)
    .single();

  if (error || !data) return null;
  return data.ema_weight;
}

// =============================================================================
// Miss Pattern Tracking & Prevention — Table: miss_patterns
// =============================================================================

export async function recordMissPattern(
  patternKey: string,
  actualDozen: number,
  predictedDozens: number[],
  contextSnapshot: {
    entropy: number;
    gapStatus: string;
    streakStatus: string;
    patternType: string;
  },
  spinSequence: number[],
  missType: string,
  severity: number
): Promise<void> {
  const sb = getSupabase();

  // Find or CREATE the pattern memory entry — CRITICAL FIX: auto-create if missing
  let patternMemoryId: string;

  // NOTE: Use .limit(1) instead of .maybeSingle() because there may be
  // duplicate pattern_key rows, and .maybeSingle() errors on multiple rows.
  const { data: existingPMRows, error: pmError } = await sb
    .from('pattern_memory')
    .select('id')
    .eq('pattern_key', patternKey)
    .limit(1);

  const existingPM = existingPMRows?.[0] || null;

  if (existingPM) {
    patternMemoryId = existingPM.id;
  } else {
    // Auto-create pattern_memory entry so miss patterns can be recorded
    const { data: newPM, error: createError } = await sb
      .from('pattern_memory')
      .insert({
        pattern_key: patternKey,
        predicted_dozens: JSON.stringify(predictedDozens),
        hit_count: 0,
        miss_count: 1,
        weight: 0.5,
        ema_weight: 0.5,
        bayesian_prior: 0.5,
        bayesian_posterior: 0.5,
        last_seen_at: new Date().toISOString(),
      })
      .select('id')
      .single();

    if (createError || !newPM) {
      console.error('Supabase recordMissPattern: failed to create pattern_memory:', createError);
      return;
    }
    patternMemoryId = newPM.id;
  }

  // Check if this exact miss pattern already exists
  // NOTE: Use .limit(1) instead of .maybeSingle() because there may be
  // duplicate rows in the table, and .maybeSingle() errors on multiple rows.
  const { data: existingMissRows, error: emError } = await sb
    .from('miss_patterns')
    .select('id, occurrence_count, severity')
    .eq('pattern_memory_id', patternMemoryId)
    .eq('actual_dozen', actualDozen)
    .eq('predicted_dozens', JSON.stringify(predictedDozens))
    .eq('miss_type', missType)
    .limit(1);

  if (emError) {
    console.error('Supabase recordMissPattern query error:', emError);
    return;
  }

  const existingMiss = existingMissRows?.[0] || null;

  if (existingMiss) {
    // Update occurrence count and severity
    const { error: updateError } = await sb
      .from('miss_patterns')
      .update({
        occurrence_count: (existingMiss.occurrence_count || 1) + 1,
        severity: Math.max(existingMiss.severity || 0, severity),
        last_occurred_at: new Date().toISOString(),
        context_snapshot: JSON.stringify(contextSnapshot),
        spin_sequence: JSON.stringify(spinSequence),
      })
      .eq('id', existingMiss.id);

    if (updateError) console.error('Supabase recordMissPattern update error:', updateError);
  } else {
    // Create new miss pattern
    const { error: insertError } = await sb
      .from('miss_patterns')
      .insert({
        pattern_memory_id: patternMemoryId,
        actual_dozen: actualDozen,
        predicted_dozens: JSON.stringify(predictedDozens),
        context_snapshot: JSON.stringify(contextSnapshot),
        spin_sequence: JSON.stringify(spinSequence),
        miss_type: missType,
        severity,
      });

    if (insertError) console.error('Supabase recordMissPattern insert error:', insertError);
  }
}

export async function getMissPatternsForPattern(patternKey: string): Promise<MissPatternInfo[]> {
  const sb = getSupabase();
  const { data: patternMemory, error: pmError } = await sb
    .from('pattern_memory')
    .select('id')
    .eq('pattern_key', patternKey)
    .single();

  if (pmError || !patternMemory) return [];

  const { data: missPatterns, error: mpError } = await sb
    .from('miss_patterns')
    .select('*')
    .eq('pattern_memory_id', patternMemory.id);

  if (mpError || !missPatterns) return [];

  return missPatterns.map((mp: Record<string, unknown>) => ({
    patternKey,
    actualDozen: mp.actual_dozen as number,
    predictedDozens: JSON.parse(mp.predicted_dozens as string),
    contextSnapshot: JSON.parse(mp.context_snapshot as string),
    spinSequence: JSON.parse(mp.spin_sequence as string),
    missType: mp.miss_type as string,
    severity: mp.severity as number,
    occurrenceCount: mp.occurrence_count as number,
  }));
}

export async function getTopMissPatterns(limit: number = 20): Promise<MissPatternInfo[]> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('miss_patterns')
    .select('*, pattern_memory(pattern_key)')
    .order('occurrence_count', { ascending: false })
    .order('severity', { ascending: false })
    .limit(limit);

  if (error || !data) return [];

  return data.map((mp: Record<string, unknown>) => ({
    patternKey: (mp.pattern_memory as Record<string, unknown>)?.pattern_key as string || 'unknown',
    actualDozen: mp.actual_dozen as number,
    predictedDozens: JSON.parse(mp.predicted_dozens as string),
    contextSnapshot: JSON.parse(mp.context_snapshot as string),
    spinSequence: JSON.parse(mp.spin_sequence as string),
    missType: mp.miss_type as string,
    severity: mp.severity as number,
    occurrenceCount: mp.occurrence_count as number,
  }));
}

export async function generateLearningInsights(
  currentContext: {
    patternType: string;
    entropy: number;
    gapStatus: string;
    streakStatus: string;
    recentSequence: number[];
  }
): Promise<LearningInsight> {
  const sb = getSupabase();

  // Quick check: if tables not available, return defaults immediately
  if (!(await areTablesAvailable())) {
    return {
      totalPatterns: 0, totalMissPatterns: 0, topMissPatterns: [],
      preventionRules: [], confidenceAdjustment: 0,
      dozenBlacklist: [], dozenBoost: [],
    };
  }

  // Get pattern memory entries (limit for speed)
  const { data: allPatterns, error: patternsError } = await sb
    .from('pattern_memory')
    .select('*')
    .limit(100)
    .abortSignal(AbortSignal.timeout(5000));

  if (patternsError) {
    console.error('Supabase generateLearningInsights error:', patternsError);
    return {
      totalPatterns: 0, totalMissPatterns: 0, topMissPatterns: [],
      preventionRules: [], confidenceAdjustment: 0,
      dozenBlacklist: [], dozenBoost: [],
    };
  }

  const totalPatterns = (allPatterns || []).length;
  let totalMissPatterns = 0;
  const topMissPatterns: MissPatternInfo[] = [];
  const preventionRules: PreventionRule[] = [];
  const dozenMissCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  const dozenHitCounts: Record<number, number> = { 1: 0, 2: 0, 3: 0 };

  for (const pm of (allPatterns || [])) {
    // Get miss patterns for this pattern
    const { data: missPatterns } = await sb
      .from('miss_patterns')
      .select('*')
      .eq('pattern_memory_id', pm.id);

    totalMissPatterns += (missPatterns || []).length;

    for (const mp of (missPatterns || [])) {
      dozenMissCounts[mp.actual_dozen] = (dozenMissCounts[mp.actual_dozen] || 0) + (mp.occurrence_count || 1);

      const predictedDozens: number[] = JSON.parse(mp.predicted_dozens);
      if (predictedDozens.includes(mp.actual_dozen)) {
        dozenHitCounts[mp.actual_dozen] = (dozenHitCounts[mp.actual_dozen] || 0) + (mp.occurrence_count || 1);
      }

      if ((mp.occurrence_count || 1) >= 1 || (mp.severity || 0) >= 0.4) {
        topMissPatterns.push({
          patternKey: pm.pattern_key,
          actualDozen: mp.actual_dozen,
          predictedDozens,
          contextSnapshot: JSON.parse(mp.context_snapshot),
          spinSequence: JSON.parse(mp.spin_sequence),
          missType: mp.miss_type,
          severity: mp.severity,
          occurrenceCount: mp.occurrence_count,
        });
      }

      const context = JSON.parse(mp.context_snapshot);
      const contextSimilarity = computeContextSimilarity(currentContext, context);

      // FIXED: Lower thresholds — occurrence_count >= 1 (was 2), similarity > 0.25 (was 0.5)
      if (contextSimilarity > 0.25 && (mp.occurrence_count || 1) >= 1) {
        preventionRules.push({
          condition: `Pattern ${pm.pattern_key} in ${context.patternType}/${context.gapStatus} context`,
          action: `AVOID dozens ${predictedDozens.join(',')} — historically misses to D${mp.actual_dozen} (${mp.occurrence_count}x)`,
          confidence: Math.min(0.95, contextSimilarity * (0.5 + (mp.occurrence_count || 1) * 0.1)),
          source: mp.miss_type,
        });
      }
    }
  }

  topMissPatterns.sort((a, b) => b.occurrenceCount - a.occurrenceCount);

  // Compute dozen blacklist and boost lists — FIXED: lower thresholds
  const dozenBlacklist: number[] = [];
  const dozenBoost: number[] = [];

  for (const d of [1, 2, 3]) {
    const missRate = dozenMissCounts[d] / Math.max(1, dozenMissCounts[d] + dozenHitCounts[d]);
    if (missRate > 0.45 && dozenMissCounts[d] >= 2) dozenBlacklist.push(d);
    if (missRate < 0.35 && dozenHitCounts[d] >= 2) dozenBoost.push(d);
  }

  // Get recent predictions for confidence adjustment
  let confidenceAdjustment = 0;
  const { data: recentPreds } = await sb
    .from('predictions')
    .select('was_win')
    .not('was_win', 'is', null)
    .order('created_at', { ascending: false })
    .limit(20);

  if (recentPreds && recentPreds.length >= 5) {
    const recentWinRate = recentPreds.filter(p => p.was_win === true).length / recentPreds.length;
    if (recentWinRate < 0.4) confidenceAdjustment = -0.15;
    else if (recentWinRate > 0.7) confidenceAdjustment = 0.1;
  }

  return {
    totalPatterns,
    totalMissPatterns,
    topMissPatterns: topMissPatterns.slice(0, 10),
    preventionRules: preventionRules.slice(0, 10),
    confidenceAdjustment,
    dozenBlacklist,
    dozenBoost,
  };
}

function computeContextSimilarity(
  current: { patternType: string; entropy: number; gapStatus: string; streakStatus: string },
  historical: { entropy: number; gapStatus: string; streakStatus: string; patternType: string }
): number {
  let score = 0;
  if (current.patternType === historical.patternType) score += 0.3;
  if (current.gapStatus === historical.gapStatus) score += 0.25;
  if (current.streakStatus === historical.streakStatus) score += 0.2;
  if (Math.abs(current.entropy - historical.entropy) < 0.3) score += 0.25;
  return score;
}

// =============================================================================
// System Performance Tracking — Table: system_performance
// =============================================================================

export async function recordSystemPerformance(
  systemName: string,
  contextKey: string,
  win: boolean
): Promise<void> {
  const sb = getSupabase();

  const { data: existingRows, error: fetchError } = await sb
    .from('system_performance')
    .select('*')
    .eq('system_name', systemName)
    .eq('context_key', contextKey)
    .limit(1);

  const existing = existingRows?.[0] || null;

  if (fetchError) {
    console.error('Supabase recordSystemPerformance query error:', fetchError);
    return;
  }

  if (existing) {
    const newTotal = (existing.total || 0) + 1;
    const newWins = (existing.wins || 0) + (win ? 1 : 0);
    const actualRate = newWins / newTotal;
    const emaAlpha = 0.1;
    const newEma = emaAlpha * actualRate + (1 - emaAlpha) * (existing.ema_win_rate || 0.5);

    const { error: updateError } = await sb
      .from('system_performance')
      .update({
        wins: newWins,
        total: newTotal,
        ema_win_rate: newEma,
      })
      .eq('id', existing.id);

    if (updateError) console.error('Supabase recordSystemPerformance update error:', updateError);
  } else {
    const { error: insertError } = await sb
      .from('system_performance')
      .insert({
        system_name: systemName,
        context_key: contextKey,
        wins: win ? 1 : 0,
        total: 1,
        ema_win_rate: win ? 0.55 : 0.45,
      });

    if (insertError) console.error('Supabase recordSystemPerformance insert error:', insertError);
  }
}

export async function getBestSystemForContext(contextKey: string): Promise<string> {
  const sb = getSupabase();

  const { data, error } = await sb
    .from('system_performance')
    .select('system_name, ema_win_rate')
    .eq('context_key', contextKey)
    .gte('total', 3)
    .order('ema_win_rate', { ascending: false })
    .limit(1);

  if (error || !data || data.length === 0 || data[0].ema_win_rate <= 0.5) {
    // Fall back to global best
    const { data: globalBest } = await sb
      .from('system_performance')
      .select('system_name')
      .gte('total', 5)
      .order('ema_win_rate', { ascending: false })
      .limit(1);

    return globalBest && globalBest.length > 0 ? globalBest[0].system_name : 'combined';
  }

  return data[0].system_name;
}

// =============================================================================
// Global Stats — Table: global_stats
// =============================================================================

export async function updateGlobalStat(key: string, value: string): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb
    .from('global_stats')
    .upsert({ key, value }, { onConflict: 'key' });

  if (error) console.error('Supabase updateGlobalStat error:', error);
}

export async function getGlobalStat(key: string): Promise<string | null> {
  const sb = getSupabase();
  const { data, error } = await sb
    .from('global_stats')
    .select('value')
    .eq('key', key)
    .single();

  if (error || !data) return null;
  return data.value;
}

// =============================================================================
// Bulk Save
// =============================================================================

export interface PatternMemoryEntry {
  patternKey: string;
  predictedDozens: number[];
  hitCount: number;
  missCount: number;
  weight: number;
  emaWeight: number;
  bayesianPrior: number;
  bayesianPosterior: number;
}

export async function bulkSavePatternMemory(entries: PatternMemoryEntry[]): Promise<void> {
  // FIXED: Increased from 10 to 50 — more patterns saved = better miss tracking
  const MAX_ENTRIES = 50;
  const sorted = [...entries].sort((a, b) =>
    (b.hitCount + b.missCount) - (a.hitCount + a.missCount)
  );
  const toSave = sorted.slice(0, MAX_ENTRIES);

  for (const entry of toSave) {
    try {
      await savePatternMemory(entry);
    } catch {
      // Skip failed saves
    }
  }
}

// =============================================================================
// Get persistent stats for UI
// =============================================================================

export async function getPersistentStats(): Promise<{
  totalSpins: number;
  totalPredictions: number;
  totalWins: number;
  totalMisses: number;
  globalWinRate: number;
  totalPatternsLearned: number;
  totalMissPatterns: number;
  bestSystem: string;
  recentWinRate: number;
}> {
  const sb = getSupabase();

  try {
    const [spinsResult, predictionsResult, winsResult, missesResult, patternsResult, missPatternsResult] = await Promise.all([
      sb.from('spins').select('*', { count: 'exact', head: true }),
      sb.from('predictions').select('*', { count: 'exact', head: true }).not('was_win', 'is', null),
      sb.from('predictions').select('*', { count: 'exact', head: true }).eq('was_win', true),
      sb.from('predictions').select('*', { count: 'exact', head: true }).eq('was_win', false),
      sb.from('pattern_memory').select('*', { count: 'exact', head: true }),
      sb.from('miss_patterns').select('*', { count: 'exact', head: true }),
    ]);

    const totalSpins = spinsResult.count || 0;
    const totalPredictions = predictionsResult.count || 0;
    const totalWins = winsResult.count || 0;
    const totalMisses = missesResult.count || 0;
    const totalPatternsLearned = patternsResult.count || 0;
    const totalMissPatterns = missPatternsResult.count || 0;
    const globalWinRate = totalPredictions > 0 ? totalWins / totalPredictions : 0;

    // Recent win rate
    const { data: recentPreds } = await sb
      .from('predictions')
      .select('was_win')
      .not('was_win', 'is', null)
      .order('created_at', { ascending: false })
      .limit(20);

    const recentWins = (recentPreds || []).filter(p => p.was_win === true).length;
    const recentWinRate = (recentPreds || []).length > 0 ? recentWins / (recentPreds || []).length : 0;

    const bestSystem = await getBestSystemForContext('global');

    return {
      totalSpins,
      totalPredictions,
      totalWins,
      totalMisses,
      globalWinRate,
      totalPatternsLearned,
      totalMissPatterns,
      bestSystem,
      recentWinRate,
    };
  } catch (error) {
    console.error('Supabase getPersistentStats error:', error);
    return {
      totalSpins: 0, totalPredictions: 0, totalWins: 0, totalMisses: 0,
      globalWinRate: 0, totalPatternsLearned: 0, totalMissPatterns: 0,
      bestSystem: 'combined', recentWinRate: 0,
    };
  }
}

// =============================================================================
// Settings — Table: settings
// =============================================================================

export async function getSetting(key: string): Promise<{ data: string | null; error: string | null }> {
  try {
    const sb = getSupabase();
    const { data, error } = await sb
      .from('settings')
      .select('value')
      .eq('key', key)
      .single();

    if (error || !data) return { data: null, error: error?.message || 'Not found' };
    return { data: data.value, error: null };
  } catch (err) {
    return { data: null, error: String(err) };
  }
}

export async function setSetting(key: string, value: string): Promise<void> {
  const sb = getSupabase();
  const { error } = await sb
    .from('settings')
    .upsert({ key, value }, { onConflict: 'key' });

  if (error) console.error('Supabase setSetting error:', error);
}

// =============================================================================
// Prediction History — Table: prediction_history
// Stores every WIN/MISS result persistently for consistent display across refreshes
// =============================================================================

export interface PredictionHistoryEntry {
  uniqueId: number;
  result: string;
  triggerNumber: number;
  totalNumber: number;
  isWin: boolean;
  explanation: string;
  system1Result: string;
  system2Result: string;
  system3Result: string;
  combinedResult: string;
  patternType: string;
  system1Win?: boolean;
  system2Win?: boolean;
  system3Win?: boolean;
  combinedWin?: boolean;
  predictedDozens: number[];
  actualDozen: number;
  confidence: number;
  source: string;
}

/** Save a single prediction history entry to Supabase */
export async function savePredictionHistoryEntry(
  entry: PredictionHistoryEntry,
  sessionId: string = 'default',
): Promise<void> {
  try {
    const sb = getSupabase();
    const { error } = await sb
      .from('prediction_history')
      .insert({
        session_id: sessionId,
        unique_id: entry.uniqueId,
        result: entry.result,
        trigger_number: entry.triggerNumber,
        total_number: entry.totalNumber,
        is_win: entry.isWin,
        explanation: entry.explanation,
        system1_result: entry.system1Result,
        system2_result: entry.system2Result,
        system3_result: entry.system3Result,
        combined_result: entry.combinedResult,
        pattern_type: entry.patternType,
        system1_win: entry.system1Win ?? null,
        system2_win: entry.system2Win ?? null,
        system3_win: entry.system3Win ?? null,
        combined_win: entry.combinedWin ?? null,
        predicted_dozens: JSON.stringify(entry.predictedDozens),
        actual_dozen: entry.actualDozen,
        confidence: entry.confidence,
        source: entry.source,
      });
    if (error) {
      // Silently ignore — table might not exist yet
      if (!error.message.includes('does not exist') && !error.message.includes('schema cache')) {
        console.error('Supabase savePredictionHistoryEntry error:', error.message);
      }
    }
  } catch {
    // Silently ignore — prediction history persistence is non-critical
  }
}

/** Load prediction history from Supabase (most recent entries first, limited) */
export async function loadPredictionHistory(
  sessionId: string = 'default',
  limit: number = 500,
): Promise<PredictionHistoryEntry[]> {
  try {
    const sb = getSupabase();
    // BUG FIX: Removed session_id filter — getRecentSpins() loads ALL spins regardless
    // of session, so prediction_history should also load across all sessions.
    // If the user's localStorage sessionId changes (new browser, cleared storage),
    // the old filter would return empty while spins loaded fine, causing
    // loadHistory to fall back to the engine's recomputed (wrong) history.
    const { data, error } = await sb
      .from('prediction_history')
      .select('*')
      .order('created_at', { ascending: true })
      .limit(limit)
      .abortSignal(AbortSignal.timeout(15000));

    if (error) {
      if (error.message.includes('does not exist') || error.message.includes('schema cache') || error.code === '42P01') {
        return []; // Table doesn't exist yet
      }
      console.error('Supabase loadPredictionHistory error:', error.message);
      return [];
    }

    if (!data || data.length === 0) return [];

    return data.map((row: Record<string, unknown>) => ({
      uniqueId: row.unique_id as number,
      result: row.result as string,
      triggerNumber: row.trigger_number as number,
      totalNumber: row.total_number as number,
      isWin: row.is_win as boolean,
      explanation: row.explanation as string,
      system1Result: row.system1_result as string,
      system2Result: row.system2_result as string,
      system3Result: row.system3_result as string,
      combinedResult: row.combined_result as string,
      patternType: row.pattern_type as string,
      system1Win: row.system1_win as boolean | undefined,
      system2Win: row.system2_win as boolean | undefined,
      system3Win: row.system3_win as boolean | undefined,
      combinedWin: row.combined_win as boolean | undefined,
      predictedDozens: JSON.parse(row.predicted_dozens as string || '[]'),
      actualDozen: row.actual_dozen as number,
      confidence: row.confidence as number,
      source: row.source as string,
    }));
  } catch (err) {
    console.error('Supabase loadPredictionHistory error:', err);
    return [];
  }
}

/** Get the count of stored prediction history entries */
export async function getPredictionHistoryCount(
  sessionId: string = 'default',
): Promise<number> {
  try {
    const sb = getSupabase();
    // BUG FIX: Removed session_id filter for consistency with loadPredictionHistory
    const { count, error } = await sb
      .from('prediction_history')
      .select('*', { count: 'exact', head: true })
      .abortSignal(AbortSignal.timeout(5000));

    if (error) return 0;
    return count || 0;
  } catch {
    return 0;
  }
}

// =============================================================================
// Auto-Create Tables — Ensures prediction_history table exists
// =============================================================================

/** Check if prediction_history table exists, and create it if not */
export async function ensurePredictionHistoryTable(): Promise<boolean> {
  try {
    const sb = getSupabase();
    // Try a simple select to check if the table exists
    const { error: checkError } = await sb
      .from('prediction_history')
      .select('id')
      .limit(1)
      .abortSignal(AbortSignal.timeout(5000));

    if (!checkError) {
      return true; // Table exists
    }

    // If error is "does not exist", we need to create it
    if (checkError.message.includes('does not exist') || checkError.message.includes('schema cache') || checkError.code === '42P01') {
      console.log('[Supabase] prediction_history table does not exist — attempting auto-create...');
      // We can't create tables via REST API, but we can try using a workaround
      // by creating it via an insert that will auto-create the table if RLS allows
      // Actually, we CANNOT create tables via REST API. Return false and inform user.
      console.log('[Supabase] Cannot auto-create table via REST API. Please run supabase-schema.sql in Supabase Dashboard.');
      return false;
    }

    return false;
  } catch {
    return false;
  }
}

// =============================================================================
// Engine State Persistence — Serialize/Deserialize full engine state
// =============================================================================
// When the engine replays spins from Supabase on startup, it starts with empty
// learning state (Markov chains, Bayesian priors, pattern memory, etc.), so
// predictions differ from what was shown live. Persisting the serialized engine
// state solves this — we restore the full learning state instead of replaying.
// =============================================================================

/** Save serialized engine state to Supabase */
export async function saveEngineState(engineState: string, spinCount: number): Promise<void> {
  try {
    // Use the settings table (key-value) to store engine state
    // Key format: "engine_state:{spinCount}" so we can track the spin count
    // The main key "engine_state_main" stores the serialized JSON
    const sb = getSupabase();

    // Save the spin count as a separate setting
    await sb
      .from('settings')
      .upsert({
        key: 'engine_state_spin_count',
        value: String(spinCount),
        updated_at: new Date().toISOString(),
      }, { onConflict: 'key' });

    // Save the engine state JSON (may be large, PostgreSQL TEXT can handle it)
    // Split into chunks if > 900KB to avoid Supabase REST API payload limits
    const MAX_CHUNK = 900000; // 900KB per chunk
    if (engineState.length <= MAX_CHUNK) {
      const { error } = await sb
        .from('settings')
        .upsert({
          key: 'engine_state_main',
          value: engineState,
          updated_at: new Date().toISOString(),
        }, { onConflict: 'key' });

      if (error) {
        if (!error.message.includes('does not exist') && !error.message.includes('schema cache')) {
          console.error('Supabase saveEngineState error:', error.message);
        }
      }

      // Remove any old chunks if they exist
      try {
        await sb.from('settings').delete().like('key', 'engine_state_chunk_%');
      } catch { /* ignore */ }
    } else {
      // Split into chunks
      const chunks = Math.ceil(engineState.length / MAX_CHUNK);
      console.log(`[EngineState] Splitting into ${chunks} chunks (${(engineState.length / 1024 / 1024).toFixed(2)}MB total)`);

      // Save chunk count
      await sb
        .from('settings')
        .upsert({
          key: 'engine_state_chunks',
          value: String(chunks),
          updated_at: new Date().toISOString(),
        }, { onConflict: 'key' });

      // Remove old single-entry state
      try { await sb.from('settings').delete().eq('key', 'engine_state_main'); } catch { /* ignore */ }

      // Save each chunk
      for (let i = 0; i < chunks; i++) {
        const chunk = engineState.slice(i * MAX_CHUNK, (i + 1) * MAX_CHUNK);
        const { error } = await sb
          .from('settings')
          .upsert({
            key: `engine_state_chunk_${i}`,
            value: chunk,
            updated_at: new Date().toISOString(),
          }, { onConflict: 'key' });

        if (error && !error.message.includes('does not exist') && !error.message.includes('schema cache')) {
          console.error(`Supabase saveEngineState chunk ${i} error:`, error.message);
        }
      }
    }
  } catch {
    // Silently ignore — engine state persistence is non-critical
  }
}

/** Load serialized engine state from Supabase */
export async function loadEngineState(): Promise<{ state: string; spinCount: number } | null> {
  try {
    const sb = getSupabase();

    // Load spin count
    const { data: countData, error: countError } = await sb
      .from('settings')
      .select('value')
      .eq('key', 'engine_state_spin_count')
      .limit(1)
      .abortSignal(AbortSignal.timeout(10000));

    if (countError || !countData || countData.length === 0) {
      return null;
    }

    const spinCount = parseInt(countData[0].value as string, 10) || 0;

    // Check if we have chunks
    const { data: chunksData } = await sb
      .from('settings')
      .select('value')
      .eq('key', 'engine_state_chunks')
      .limit(1)
      .abortSignal(AbortSignal.timeout(5000));

    let state = '';

    if (chunksData && chunksData.length > 0) {
      // Load from chunks
      const numChunks = parseInt(chunksData[0].value as string, 10) || 0;
      for (let i = 0; i < numChunks; i++) {
        const { data: chunkData, error: chunkError } = await sb
          .from('settings')
          .select('value')
          .eq('key', `engine_state_chunk_${i}`)
          .limit(1)
          .abortSignal(AbortSignal.timeout(15000));

        if (chunkError || !chunkData || chunkData.length === 0) {
          console.error(`Failed to load engine state chunk ${i}`);
          return null;
        }
        state += chunkData[0].value as string;
      }
    } else {
      // Load from single entry
      const { data: stateData, error: stateError } = await sb
        .from('settings')
        .select('value')
        .eq('key', 'engine_state_main')
        .limit(1)
        .abortSignal(AbortSignal.timeout(15000));

      if (stateError || !stateData || stateData.length === 0) {
        return null;
      }
      state = stateData[0].value as string;
    }

    if (!state) return null;

    return { state, spinCount };
  } catch {
    return null;
  }
}
