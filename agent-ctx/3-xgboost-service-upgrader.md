# Task 3: XGBoost Service Upgrader

## Summary
Upgraded the XGBoost Roulette AI Prediction Service at `/home/z/my-project/mini-services/xgboost-service/index.py` with 5 fixes as specified.

## Changes Made

### Fix 1: Auto-load correct model
- Added `_version_key()` static method to extract Unix timestamp from filename
- `load_latest_model()` now sorts by version timestamp from filename, NOT by mtime
- Falls back to next model if top one lacks _features.json companion

### Fix 2: Feature name extraction fallback
- Three-tier fallback: companion file → booster feature_names → `get_standard_feature_names()`
- New `get_standard_feature_names()` function reconstructs feature names from dummy spin sequence

### Fix 3: Enhanced prediction with adjustments
- New `predict_with_adjustments()` method with due-dozen boost, miss recovery, confidence calibration
- `/api/predict` now uses adjusted predictions
- `/api/predict-raw` added for backward compatibility (plain XGBoost)

### Fix 4: Advanced features
- momentum_d{1,2,3}: Rate of change (recent 5 vs recent 20)
- mean_reversion_d{1,2,3}: Deviation from expected 33.3%
- consecutive_same_dozen: Consecutive same-dozen count
- dozen_transition_entropy: Entropy of transitions in last 10 spins
- weighted_gap_d{1,2,3}: Recency-weighted gap
- hot_cold_d{1,2,3}: Hot/cold indicator

### Fix 5: Ensemble endpoint
- `/api/predict-ensemble` combines XGBoost (60%) + due-dozen (25%) + momentum (15%)
- Response includes `ensemble_components` and `ensemble_weights`

## Verification
- Service starts on port 3030
- All endpoints tested and working
- Due-dozen boost confirmed with gap > 8 test case
