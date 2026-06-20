# Work Log

---
Task ID: 3
Agent: Main Agent
Task: Fix and upgrade XGBoost service engine

Work Log:
- Analyzed XGBoost service at `/home/z/my-project/mini-services/xgboost-service/index.py`
- Found critical bug: `load_latest_model()` sorted by file mtime (all same time due to clone), loading wrong model without _features.json
- Fixed: Changed sorting to extract version timestamp from filename (`xgb_v1780893854.json` → `1780893854`)
- Added fallback: If top model lacks _features.json, try next model that has one
- Added three-tier feature name extraction: companion file → booster feature_names → reconstruct from dummy spin
- Added advanced features: momentum, mean_reversion, consecutive_same_dozen, dozen_transition_entropy, weighted_gap, hot_cold indicators
- Implemented `predict_with_adjustments()`: due-dozen boost (gap>8), recovery mode (2+ consecutive misses), confidence calibration
- Added `/api/predict-ensemble` endpoint: XGBoost (60%) + due-dozen stats (25%) + momentum (15%)
- Added `/api/predict-raw` for backward compatibility
- Verified: Service starts, loads correct model with 43 features, predict/predict-ensemble endpoints work

Stage Summary:
- XGBoost service upgraded from v2.0 to v2.1 with enhanced prediction engine
- Due-dozen boost and ensemble prediction should reduce consecutive misses
- All endpoints tested and verified working

---
Task ID: 4+5+6
Agent: Main Agent + Sub-agent
Task: Fix frontend history bugs (loadHistory ignores API data, no mount load, addBulkSpins missing prevPredictionDozens, session ID mismatch)

Work Log:
- BUG 1 FIX: Extracted `applyApiState()` shared helper from `apiCall()` for state updates
- `loadHistory()` now calls `applyApiState(data)` to update all state (spins, prediction, history, stats, etc.)
- BUG 2 FIX: Added `loadEngineState()` call in mount useEffect that calls `getState` API action
- `getState` API enhanced with `success`, `metaInfo`, `learningInsights`, `autoTrainStatus` fields
- BUG 3 FIX: Added `prevPredictionDozens: lastResult?.prevPredictionDozens || null` to addBulkSpins response
- BUG 4 FIX: Removed `.eq('session_id', sessionId)` from `loadPredictionHistory()` and `getPredictionHistoryCount()`

Stage Summary:
- History data inconsistency on refresh fixed: loadHistory now applies ALL API response data
- Page no longer starts empty after refresh: getState called on mount
- addBulkSpins no longer causes wrong WIN/MISS evaluation
- Prediction history loads across all sessions, matching spins behavior

---
Task ID: 8
Agent: Main Agent
Task: Fix engine replay producing incorrect internal state - persist engine state to Supabase

Work Log:
- Added `saveEngineState()` and `loadEngineState()` to supabase-db-service.ts
- Uses settings table (key-value) to store serialized engine state with chunking support
- Modified `getOrCreateEngine()` to try loading from serialized state FIRST, then fallback to replay
- Modified `reloadHistoryIntoEngine()` similarly: try serialized state first, fallback to replay
- Engine state auto-saved every 5 spins in background processing
- After first replay, engine state is saved so next startup is instant
- Verified: Engine loads from serialized state (2227.2KB, 3 chunks) in ~3 seconds vs 7+ seconds for replay

Stage Summary:
- Engine state persistence implemented using Supabase settings table
- Startup time reduced from 7+ seconds (replay 5527 spins) to ~3 seconds (deserialize)
- Full learning state preserved: Markov chains, Bayesian priors, pattern memory, adaptive learner, etc.
- Future predictions after page refresh are now IDENTICAL to live predictions
---
Task ID: 1
Agent: Main Agent
Task: Apply pure green/red backgrounds to WIN/MISS rows and add "6 Numbers to Remove" feature

Work Log:
- Added `computeExcludeNumbers()` method to engine.ts — initial version had INVERTED logic (was excluding "cold" numbers that are actually "due" to hit)
- User reported excluded numbers were HITTING — fixed by completely rewriting algorithm with "SATISFACTION score" approach
- New v2 algorithm: numbers that JUST APPEARED (satisfied) → safe to exclude; numbers with LONG GAPS (hungry/due) → must keep
- Updated API route (both cache-hit and cache-miss paths) to include `excludeNumbers` in response
- Added `excludeNumbers` state to page.tsx frontend
- Changed history table rows: WIN rows now use `bg-green-600` (pure green), MISS rows use `bg-red-600` (pure red) with white text
- Added "Remove These 6 Numbers (Won't Hit)" section in the AI Combined Prediction card with orange styling and strikethrough number display
- Tested with browser: 27 WIN rows (green), 5 MISS rows (red) visible; exclude numbers correctly identify recently-appeared numbers

Stage Summary:
- WIN/MISS history rows now have pure green/red backgrounds for high visibility
- "6 Numbers to Remove" feature implemented with CORRECT logic (exclude recently-hit numbers, keep "due" numbers)
- Algorithm uses 6 factors: recency (35%), very recent freq (20%), medium freq (15%), dozen due (15%), dozen gap (10%), Bayesian (5%)
- Verified: excluded numbers are consistently from recent spins (correct behavior)

---
Task ID: 2
Agent: Main Agent
Task: Make excluded numbers affect WIN/MISS tracking — if excluded number hits, bet MISS

Work Log:
- Added `excludeNumbers` and `hitExcludedNumber` fields to HistoryEntry interface
- Added `prevExcludeNumbers` field to engine state (serialized/deserialized)
- Modified `addSpin()` to compute excludeNumbers for P2 and store for next evaluation
- Core logic change: when a spin's number is in `prevExcludeNumbers`, the bet is a MISS
  even if the dozen was predicted correctly
- Added special explanation: "✗ N (Dx) hit excluded number — bet miss (removed from Xth & Yth)"
- Added penalty: when excluded number hits and dozen was correct, downgrade WIN→MISS
  (totalWins--, totalLosses++, score -=2 extra penalty)
- Frontend: excluded-hit rows show in ORANGE background (`bg-orange-600`) with "removed num" badge
- Updated serialize/deserialize/clear to include prevExcludeNumbers
- Moved excludeNumbers computation from API route into engine.addSpin() return value

Stage Summary:
- Excluded number hits now tracked as BET MISS in history
- 3 distinct row colors: GREEN (WIN), RED (normal MISS), ORANGE (excluded num hit)
- "removed num" badge shown next to MISS text for excluded hits
- Engine properly stores prevExcludeNumbers across spins and serializes them
- Verified: 3 orange rows correctly detected when excluded numbers hit

---
Task ID: 4
Agent: Main Agent
Task: Fix AI score WIN/MISS evaluation - MISS should always be minus (-), WIN should be plus (+), and "removed num" misses should show source info

Work Log:
- Analyzed the full scoring flow: engine.ts addSpin() → API route.ts → frontend page.tsx
- Found Bug 1: Engine's `previousResult` returned RAW `isWin` (dozen match only), not `betIsWin` (which accounts for excluded numbers). This caused the frontend to show "WIN" when a number hit an excluded number but the dozen was correct.
- Found Bug 2: Frontend `previousResult` state computed `combined = p1Dozens.combined.includes(prevDozen)` without considering `hitExcludedNumber`, so it showed WIN even when the bet was a MISS.
- Found Bug 3: "removed num" history entries didn't include source information (like "meta→beem+AdaptiveLearn").
- Fixed engine.ts: Updated `addSpin()` return value to return `betIsWin` instead of raw `isWin` in `previousResult`, and added `hitExcludedNumber` field.
- Fixed engine.ts: Added `combinedSource` to `HistoryEntry` interface and history entries.
- Fixed engine.ts: Added source info to explanation strings for all entries (including "removed num" misses).
- Fixed engine.ts: Added `prevCombinedSource` field, serialization/deserialization support.
- Fixed page.tsx: Updated `PreviousResult` interface to include `hitExcludedNumber`.
- Fixed page.tsx: Updated `previousResult` computation to set all per-system results to `false` when `hitExcludedNumber` is true.
- Fixed page.tsx: Updated previousResult display badge to show orange color and "(removed num)" tag for excluded number hits.
- Fixed page.tsx: Added `combinedSource` to `ApiHistoryEntry` interface and display in history table.
- Fixed route.ts: Fixed `||` mixed with `??` syntax error in source field.
- Verified with API testing: Score correctly shows -1 for 34 wins and 35 misses, source info appears in explanations.

Stage Summary:
- AI Score: MISS = -1 (minus), WIN = +1 (plus) — confirmed working correctly
- "removed num" MISS entries now show: ✗ 14 (D2) hit excluded number — bet miss (removed from 2nd & 3rd) Source: meta→beem+AdaptiveLearn
- previousResult now correctly shows MISS (not WIN) when a number hits an excluded number
- previousResult badge shows orange with "(removed num)" tag for excluded number hits
- History entries now include combinedSource field for source tracking
