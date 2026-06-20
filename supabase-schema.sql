-- =============================================================================
-- Supabase SQL Schema — Roulette AI Prediction Engine (Supabase ONLY)
-- =============================================================================
-- Run this ENTIRE SQL in the Supabase SQL Editor to create all required tables.
-- Copy-paste this whole file into: Supabase Dashboard → SQL Editor → New Query
-- =============================================================================

-- Enable UUID extension
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- Spins table — every roulette spin
CREATE TABLE IF NOT EXISTS spins (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  number INTEGER NOT NULL,
  dozen INTEGER NOT NULL,
  session_id TEXT NOT NULL DEFAULT 'default',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Predictions table — every AI prediction
CREATE TABLE IF NOT EXISTS predictions (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  spin_id TEXT NOT NULL REFERENCES spins(id) ON DELETE CASCADE,
  predicted_dozens TEXT NOT NULL,
  pattern_type TEXT NOT NULL,
  confidence FLOAT NOT NULL DEFAULT 0.5,
  source TEXT NOT NULL DEFAULT '',
  system_label TEXT NOT NULL DEFAULT 'combined',
  was_win BOOLEAN,
  verified_at TIMESTAMPTZ,
  verified_by_spin_id TEXT REFERENCES spins(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Pattern Memory table — learned weights across sessions
CREATE TABLE IF NOT EXISTS pattern_memory (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  pattern_key TEXT UNIQUE NOT NULL,
  predicted_dozens TEXT NOT NULL,
  hit_count INTEGER NOT NULL DEFAULT 0,
  miss_count INTEGER NOT NULL DEFAULT 0,
  weight FLOAT NOT NULL DEFAULT 1.0,
  ema_weight FLOAT NOT NULL DEFAULT 1.0,
  bayesian_prior FLOAT NOT NULL DEFAULT 0.333,
  bayesian_posterior FLOAT NOT NULL DEFAULT 0.333,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Miss Pattern table — WHY misses happen, HOW to prevent them
CREATE TABLE IF NOT EXISTS miss_patterns (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  pattern_memory_id TEXT NOT NULL REFERENCES pattern_memory(id) ON DELETE CASCADE,
  actual_dozen INTEGER NOT NULL,
  predicted_dozens TEXT NOT NULL,
  context_snapshot TEXT NOT NULL DEFAULT '{}',
  spin_sequence TEXT NOT NULL DEFAULT '[]',
  miss_type TEXT NOT NULL DEFAULT 'wrong-dozen',
  severity FLOAT NOT NULL DEFAULT 0.5,
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  last_occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- System Performance table — which AI system works best when
CREATE TABLE IF NOT EXISTS system_performance (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  system_name TEXT NOT NULL,
  context_key TEXT NOT NULL,
  wins INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL DEFAULT 0,
  ema_win_rate FLOAT NOT NULL DEFAULT 0.5,
  last_updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (system_name, context_key)
);

-- Global Stats table — aggregate statistics
CREATE TABLE IF NOT EXISTS global_stats (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT UNIQUE NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Settings table — persistent configuration
CREATE TABLE IF NOT EXISTS settings (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT UNIQUE NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- XGBoost Training Log table
CREATE TABLE IF NOT EXISTS xgboost_training_logs (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  model_version TEXT NOT NULL,
  training_spins INTEGER NOT NULL DEFAULT 0,
  accuracy FLOAT NOT NULL DEFAULT 0,
  features TEXT NOT NULL DEFAULT '[]',
  hyperparams TEXT NOT NULL DEFAULT '{}',
  is_active BOOLEAN NOT NULL DEFAULT false,
  trained_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Prediction History table — stores every WIN/MISS result persistently
-- This ensures history is consistent across page refreshes (no re-computation)
CREATE TABLE IF NOT EXISTS prediction_history (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id TEXT NOT NULL DEFAULT 'default',
  unique_id INTEGER NOT NULL,
  result TEXT NOT NULL, -- 'WIN' or 'MISS'
  trigger_number INTEGER NOT NULL,
  total_number INTEGER NOT NULL,
  is_win BOOLEAN NOT NULL,
  explanation TEXT NOT NULL DEFAULT '',
  system1_result TEXT NOT NULL DEFAULT 'N/A',
  system2_result TEXT NOT NULL DEFAULT 'N/A',
  system3_result TEXT NOT NULL DEFAULT 'N/A',
  combined_result TEXT NOT NULL DEFAULT 'wait',
  pattern_type TEXT NOT NULL DEFAULT 'wait',
  system1_win BOOLEAN,
  system2_win BOOLEAN,
  system3_win BOOLEAN,
  combined_win BOOLEAN,
  predicted_dozens TEXT NOT NULL DEFAULT '[]', -- what was predicted (combined)
  actual_dozen INTEGER NOT NULL DEFAULT 0, -- what actually came
  confidence FLOAT NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =============================================================================
-- Indexes for performance
-- =============================================================================

CREATE INDEX IF NOT EXISTS idx_spins_created_at ON spins(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_predictions_was_win ON predictions(was_win);
CREATE INDEX IF NOT EXISTS idx_predictions_pattern_type ON predictions(pattern_type);
CREATE INDEX IF NOT EXISTS idx_predictions_system_label ON predictions(system_label);
CREATE INDEX IF NOT EXISTS idx_predictions_created_at ON predictions(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_pattern_memory_pattern_key ON pattern_memory(pattern_key);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_miss_type ON miss_patterns(miss_type);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_actual_dozen ON miss_patterns(actual_dozen);
CREATE INDEX IF NOT EXISTS idx_miss_patterns_occurrence_count ON miss_patterns(occurrence_count DESC);
CREATE INDEX IF NOT EXISTS idx_system_performance_system_name ON system_performance(system_name);
CREATE INDEX IF NOT EXISTS idx_prediction_history_session_id ON prediction_history(session_id);
CREATE INDEX IF NOT EXISTS idx_prediction_history_created_at ON prediction_history(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_prediction_history_is_win ON prediction_history(is_win);

-- =============================================================================
-- RLS Policies — Allow full access with the anon key (service_role key)
-- =============================================================================

-- Enable RLS on all tables
ALTER TABLE spins ENABLE ROW LEVEL SECURITY;
ALTER TABLE predictions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pattern_memory ENABLE ROW LEVEL SECURITY;
ALTER TABLE miss_patterns ENABLE ROW LEVEL SECURITY;
ALTER TABLE system_performance ENABLE ROW LEVEL SECURITY;
ALTER TABLE global_stats ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE xgboost_training_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE prediction_history ENABLE ROW LEVEL SECURITY;

-- Create policies that allow ALL access (for both anon and service_role keys)
CREATE POLICY "Allow all access to spins" ON spins FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to predictions" ON predictions FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to pattern_memory" ON pattern_memory FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to miss_patterns" ON miss_patterns FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to system_performance" ON system_performance FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to global_stats" ON global_stats FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to settings" ON settings FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to xgboost_training_logs" ON xgboost_training_logs FOR ALL USING (true) WITH CHECK (true);
CREATE POLICY "Allow all access to prediction_history" ON prediction_history FOR ALL USING (true) WITH CHECK (true);

-- Engine State table — persists full serialized engine state for accurate reload
-- (currently uses the settings table as fallback; this table is for future use)
CREATE TABLE IF NOT EXISTS engine_state (
  id TEXT PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT UNIQUE NOT NULL,
  state TEXT NOT NULL DEFAULT '',
  spin_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE engine_state ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Allow all access to engine_state" ON engine_state FOR ALL USING (true) WITH CHECK (true);
