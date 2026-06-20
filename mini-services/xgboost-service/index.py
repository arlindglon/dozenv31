#!/usr/bin/env python3
# =============================================================================
# XGBoost Roulette AI Prediction Service
# =============================================================================
# This Python service uses XGBoost (Extreme Gradient Boosting) to:
#   1. Train on historical roulette spin data
#   2. Predict which dozen(s) will hit next
#   3. Analyze miss patterns and learn from them
#   4. Provide feature importance and model insights
#   5. Auto-load last trained model on startup (sorted by version timestamp)
#   6. Cross-session analysis of recurring miss patterns
#   7. Persistent miss pattern database via SQLite
#   8. Enhanced prediction with due-dozen boost & miss recovery
#   9. Ensemble prediction combining XGBoost + statistical methods
#  10. Advanced feature engineering (momentum, mean reversion, entropy, etc.)
#
# Port: 3030
# Start: python3 index.py  OR  run start.bat
# =============================================================================

import json
import os
import sys
import time
import math
import numpy as np
import sqlite3
from datetime import datetime
from flask import Flask, request, jsonify
from flask_cors import CORS

# ML imports
try:
    import xgboost as xgb
    from sklearn.model_selection import train_test_split
    from sklearn.metrics import accuracy_score, classification_report
    SKLEARN_AVAILABLE = True
except ImportError:
    SKLEARN_AVAILABLE = False
    print("[WARN] scikit-learn or xgboost not available. Install: pip3 install xgboost scikit-learn")

# =============================================================================
# Configuration
# =============================================================================
PORT = 3030
MODEL_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'models')
DATA_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'data')
os.makedirs(MODEL_DIR, exist_ok=True)
os.makedirs(DATA_DIR, exist_ok=True)

DB_PATH = os.path.join(DATA_DIR, 'learning.db')

# =============================================================================
# SQLite Learning Database
# =============================================================================

class LearningDB:
    """Persistent SQLite database for miss patterns and learning data."""

    def __init__(self, db_path):
        self.db_path = db_path
        self._init_db()

    def _get_conn(self):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        return conn

    def _init_db(self):
        """Initialize database tables."""
        conn = self._get_conn()
        cursor = conn.cursor()

        cursor.execute('''
            CREATE TABLE IF NOT EXISTS miss_patterns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                predicted_dozens TEXT NOT NULL,
                actual_dozen INTEGER NOT NULL,
                confidence REAL NOT NULL,
                miss_type TEXT NOT NULL,
                context_features TEXT,
                spin_context TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )
        ''')

        cursor.execute('''
            CREATE TABLE IF NOT EXISTS hit_patterns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                timestamp TEXT NOT NULL,
                predicted_dozens TEXT NOT NULL,
                actual_dozen INTEGER NOT NULL,
                confidence REAL NOT NULL,
                context_features TEXT,
                spin_context TEXT,
                created_at TEXT DEFAULT (datetime('now'))
            )
        ''')

        cursor.execute('''
            CREATE TABLE IF NOT EXISTS session_summaries (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL UNIQUE,
                start_time TEXT NOT NULL,
                end_time TEXT,
                total_predictions INTEGER DEFAULT 0,
                total_hits INTEGER DEFAULT 0,
                total_misses INTEGER DEFAULT 0,
                avg_confidence REAL DEFAULT 0,
                model_version TEXT,
                created_at TEXT DEFAULT (datetime('now')),
                updated_at TEXT DEFAULT (datetime('now'))
            )
        ''')

        cursor.execute('''
            CREATE TABLE IF NOT EXISTS cross_session_rules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                rule_type TEXT NOT NULL,
                pattern_signature TEXT NOT NULL,
                description TEXT NOT NULL,
                occurrence_count INTEGER DEFAULT 1,
                last_seen TEXT,
                priority TEXT DEFAULT 'medium',
                created_at TEXT DEFAULT (datetime('now')),
                updated_at TEXT DEFAULT (datetime('now'))
            )
        ''')

        # Create indexes for fast lookup
        cursor.execute('CREATE INDEX IF NOT EXISTS idx_miss_session ON miss_patterns(session_id)')
        cursor.execute('CREATE INDEX IF NOT EXISTS idx_miss_type ON miss_patterns(miss_type)')
        cursor.execute('CREATE INDEX IF NOT EXISTS idx_miss_actual ON miss_patterns(actual_dozen)')
        cursor.execute('CREATE INDEX IF NOT EXISTS idx_hit_session ON hit_patterns(session_id)')
        cursor.execute('CREATE INDEX IF NOT EXISTS idx_css_rule_type ON cross_session_rules(rule_type)')
        cursor.execute('CREATE INDEX IF NOT EXISTS idx_css_pattern ON cross_session_rules(pattern_signature)')

        conn.commit()
        conn.close()

    def record_miss(self, session_id, predicted_dozens, actual_dozen, confidence,
                    miss_type, context_features=None, spin_context=None):
        """Record a miss event in the database."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('''
            INSERT INTO miss_patterns
            (session_id, timestamp, predicted_dozens, actual_dozen, confidence,
             miss_type, context_features, spin_context)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ''', (
            session_id,
            datetime.now().isoformat(),
            json.dumps(predicted_dozens) if isinstance(predicted_dozens, list) else str(predicted_dozens),
            actual_dozen,
            confidence,
            miss_type,
            json.dumps(context_features) if context_features else None,
            json.dumps(spin_context) if spin_context else None,
        ))
        conn.commit()
        conn.close()

    def record_hit(self, session_id, predicted_dozens, actual_dozen, confidence,
                   context_features=None, spin_context=None):
        """Record a hit event in the database."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('''
            INSERT INTO hit_patterns
            (session_id, timestamp, predicted_dozens, actual_dozen, confidence,
             context_features, spin_context)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        ''', (
            session_id,
            datetime.now().isoformat(),
            json.dumps(predicted_dozens) if isinstance(predicted_dozens, list) else str(predicted_dozens),
            actual_dozen,
            confidence,
            json.dumps(context_features) if context_features else None,
            json.dumps(spin_context) if spin_context else None,
        ))
        conn.commit()
        conn.close()

    def update_session_summary(self, session_id, total_predictions, total_hits,
                               total_misses, avg_confidence, model_version=None):
        """Insert or update a session summary."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('''
            INSERT INTO session_summaries
            (session_id, start_time, end_time, total_predictions, total_hits,
             total_misses, avg_confidence, model_version)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(session_id) DO UPDATE SET
                end_time = excluded.end_time,
                total_predictions = excluded.total_predictions,
                total_hits = excluded.total_hits,
                total_misses = excluded.total_misses,
                avg_confidence = excluded.avg_confidence,
                model_version = excluded.model_version,
                updated_at = datetime('now')
        ''', (
            session_id,
            datetime.now().isoformat(),
            datetime.now().isoformat(),
            total_predictions,
            total_hits,
            total_misses,
            avg_confidence,
            model_version,
        ))
        conn.commit()
        conn.close()

    def get_cross_session_misses(self, limit=100):
        """Get miss patterns across all sessions."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('''
            SELECT session_id, timestamp, predicted_dozens, actual_dozen,
                   confidence, miss_type, context_features, spin_context
            FROM miss_patterns
            ORDER BY timestamp DESC
            LIMIT ?
        ''', (limit,))
        rows = cursor.fetchall()
        conn.close()
        return [dict(row) for row in rows]

    def get_repeated_miss_patterns(self):
        """Find miss patterns that repeat across sessions."""
        conn = self._get_conn()
        cursor = conn.cursor()

        # Find patterns by actual_dozen + miss_type combination
        cursor.execute('''
            SELECT actual_dozen, miss_type, COUNT(*) as count,
                   AVG(confidence) as avg_confidence,
                   GROUP_CONCAT(DISTINCT session_id) as sessions
            FROM miss_patterns
            GROUP BY actual_dozen, miss_type
            HAVING COUNT(DISTINCT session_id) > 1
            ORDER BY count DESC
        ''')
        rows = cursor.fetchall()
        conn.close()
        return [dict(row) for row in rows]

    def upsert_cross_session_rule(self, rule_type, pattern_signature, description, priority='medium'):
        """Insert or update a cross-session rule."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('''
            SELECT id, occurrence_count FROM cross_session_rules
            WHERE rule_type = ? AND pattern_signature = ?
        ''', (rule_type, pattern_signature))
        existing = cursor.fetchone()

        if existing:
            cursor.execute('''
                UPDATE cross_session_rules
                SET occurrence_count = ?, last_seen = ?, updated_at = datetime('now')
                WHERE id = ?
            ''', (existing['occurrence_count'] + 1, datetime.now().isoformat(), existing['id']))
        else:
            cursor.execute('''
                INSERT INTO cross_session_rules
                (rule_type, pattern_signature, description, occurrence_count, last_seen, priority)
                VALUES (?, ?, ?, 1, ?, ?)
            ''', (rule_type, pattern_signature, description, datetime.now().isoformat(), priority))

        conn.commit()
        conn.close()

    def get_all_rules(self):
        """Get all cross-session rules."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('''
            SELECT rule_type, pattern_signature, description,
                   occurrence_count, last_seen, priority
            FROM cross_session_rules
            ORDER BY occurrence_count DESC, priority DESC
        ''')
        rows = cursor.fetchall()
        conn.close()
        return [dict(row) for row in rows]

    def get_recent_miss_rate(self, limit=50):
        """Get the miss rate for the most recent predictions."""
        conn = self._get_conn()
        cursor = conn.cursor()

        cursor.execute('SELECT COUNT(*) as cnt FROM miss_patterns')
        total_misses = cursor.fetchone()['cnt']

        cursor.execute('SELECT COUNT(*) as cnt FROM hit_patterns')
        total_hits = cursor.fetchone()['cnt']

        # Recent confidence average
        cursor.execute('''
            SELECT AVG(confidence) as avg_conf FROM (
                SELECT confidence FROM miss_patterns ORDER BY timestamp DESC LIMIT ?
            )
        ''', (limit,))
        row = cursor.fetchone()
        avg_miss_conf = row['avg_conf'] if row['avg_conf'] else 0.5

        conn.close()

        total = total_misses + total_hits
        miss_rate = total_misses / max(total, 1)

        return {
            'total_misses': total_misses,
            'total_hits': total_hits,
            'miss_rate': round(miss_rate, 4),
            'avg_miss_confidence': round(avg_miss_conf, 4),
        }

    def get_consecutive_misses(self, limit=10):
        """Count consecutive misses from the most recent records."""
        conn = self._get_conn()
        cursor = conn.cursor()

        # Get recent misses in reverse chronological order
        cursor.execute('''
            SELECT miss_type FROM miss_patterns
            ORDER BY timestamp DESC
            LIMIT ?
        ''', (limit,))
        miss_rows = cursor.fetchall()

        # Get recent hits
        cursor.execute('''
            SELECT id FROM hit_patterns
            ORDER BY timestamp DESC
            LIMIT 1
        ''')
        latest_hit = cursor.fetchone()

        conn.close()

        # Simple heuristic: count recent miss timestamps
        # A more accurate approach would need a unified prediction log,
        # but we approximate from the miss/hit pattern tables
        if not miss_rows:
            return 0

        # Check if the last event was a miss (miss table has more recent entries)
        return len(miss_rows)

    def get_session_count(self):
        """Get the number of distinct sessions."""
        conn = self._get_conn()
        cursor = conn.cursor()
        cursor.execute('SELECT COUNT(DISTINCT session_id) as cnt FROM miss_patterns')
        miss_sessions = cursor.fetchone()['cnt']
        cursor.execute('SELECT COUNT(DISTINCT session_id) as cnt FROM hit_patterns')
        hit_sessions = cursor.fetchone()['cnt']
        conn.close()
        return max(miss_sessions, hit_sessions)


# =============================================================================
# Feature Engineering
# =============================================================================

def dozen_from_number(num):
    """Convert roulette number to dozen (0, 1, 2, 3)"""
    if num == 0: return 0
    if 1 <= num <= 12: return 1
    if 13 <= num <= 24: return 2
    if 25 <= num <= 36: return 3
    return 0

def extract_features(spin_sequence, window_sizes=[5, 10, 20]):
    """
    Extract features from a sequence of roulette spins.

    Features (enhanced v3):
    - Last N dozens (one-hot encoded)
    - Dozen frequencies in last N spins
    - Gap since each dozen appeared
    - Streak length of current dozen
    - Entropy of recent dozen distribution
    - Transition patterns (last dozen -> next)
    - Oscillation score
    - Chi-square deviation
    - Due score for each dozen (quadratic gap)
    - momentum_d{1,2,3}: Rate of change of frequency (recent 5 vs recent 20)
    - mean_reversion_d{1,2,3}: How far each dozen's frequency deviates from expected 33%
    - consecutive_same_dozen: How many of the last N spins were the same dozen
    - dozen_transition_entropy: Entropy of transitions in last 10 spins
    - weighted_gap_d{1,2,3}: Gap weighted by recency (recent gaps matter more)
    - hot_cold_d{1,2,3}: Hot/cold indicator for each dozen
    """
    if len(spin_sequence) == 0:
        return None

    dozens = [dozen_from_number(s) for s in spin_sequence]
    non_zero = [d for d in dozens if d != 0]

    if len(non_zero) < 3:
        return None

    features = {}

    # 1. Last dozen (one-hot)
    last_d = non_zero[-1] if non_zero else 0
    for d in [1, 2, 3]:
        features[f'last_dozen_is_{d}'] = 1 if last_d == d else 0

    # 2. Second-to-last dozen (one-hot)
    prev_d = non_zero[-2] if len(non_zero) >= 2 else 0
    for d in [1, 2, 3]:
        features[f'prev_dozen_is_{d}'] = 1 if prev_d == d else 0

    # 3. Third-to-last dozen (one-hot)
    prev2_d = non_zero[-3] if len(non_zero) >= 3 else 0
    for d in [1, 2, 3]:
        features[f'prev2_dozen_is_{d}'] = 1 if prev2_d == d else 0

    # 4. Dozen frequencies in windows
    for w in window_sizes:
        window = non_zero[-w:] if len(non_zero) >= w else non_zero
        total = len(window)
        for d in [1, 2, 3]:
            count = window.count(d)
            features[f'freq_d{d}_w{w}'] = count / max(total, 1)

    # 5. Gap since each dozen appeared
    for d in [1, 2, 3]:
        gap = 0
        for i in range(len(non_zero) - 1, -1, -1):
            if non_zero[i] == d:
                break
            gap += 1
        else:
            gap = len(non_zero)
        features[f'gap_d{d}'] = gap
        features[f'gap_d{d}_normalized'] = gap / max(len(non_zero), 1)

    # 6. Streak length (how many times same dozen in a row)
    streak = 1
    for i in range(len(non_zero) - 2, -1, -1):
        if non_zero[i] == last_d:
            streak += 1
        else:
            break
    features['current_streak'] = streak
    features['current_streak_normalized'] = min(streak / 5.0, 1.0)

    # 7. Entropy of recent distribution
    recent = non_zero[-20:] if len(non_zero) >= 20 else non_zero
    total = len(recent)
    entropy = 0
    for d in [1, 2, 3]:
        p = recent.count(d) / total
        if p > 0:
            entropy -= p * np.log2(p)
    features['entropy'] = entropy
    features['entropy_normalized'] = entropy / 1.585  # normalize by max entropy

    # 8. Transition features (last 2 dozens -> pattern key)
    if len(non_zero) >= 2:
        features['transition_key'] = f'{prev_d}-{last_d}'
        # One-hot for common transitions
        transitions = ['1-1','1-2','1-3','2-1','2-2','2-3','3-1','3-2','3-3']
        trans = f'{prev_d}-{last_d}'
        for t in transitions:
            features[f'trans_{t}'] = 1 if trans == t else 0

    # 9. Oscillation score
    if len(non_zero) >= 4:
        osc_count = 0
        for i in range(len(non_zero) - 2, max(len(non_zero) - 10, -1), -1):
            if i + 1 < len(non_zero) and non_zero[i] != non_zero[i + 1]:
                osc_count += 1
        features['oscillation_score'] = osc_count / min(9, len(non_zero) - 1)
    else:
        features['oscillation_score'] = 0

    # 10. Chi-square deviation
    if total >= 10:
        expected = total / 3
        chi2 = sum((recent.count(d) - expected) ** 2 / expected for d in [1, 2, 3])
        features['chi_square'] = chi2
    else:
        features['chi_square'] = 0

    # 11. Due score for each dozen (quadratic gap)
    for d in [1, 2, 3]:
        gap = features[f'gap_d{d}']
        features[f'due_d{d}'] = gap * gap * 0.01

    # 12. Number of spins (proxy for data confidence)
    features['total_spins'] = len(non_zero)

    # =========================================================================
    # NEW ADVANCED FEATURES (v3)
    # =========================================================================

    # 13. Momentum indicators: Rate of change of frequency (recent 5 vs recent 20)
    window_short = non_zero[-5:] if len(non_zero) >= 5 else non_zero
    window_long = non_zero[-20:] if len(non_zero) >= 20 else non_zero
    for d in [1, 2, 3]:
        freq_short = window_short.count(d) / max(len(window_short), 1)
        freq_long = window_long.count(d) / max(len(window_long), 1)
        # Momentum = short-term frequency minus long-term frequency
        features[f'momentum_d{d}'] = round(freq_short - freq_long, 4)

    # 14. Mean reversion signals: How far each dozen's frequency deviates from expected 33.3%
    expected_freq = 1.0 / 3.0
    for d in [1, 2, 3]:
        freq_w20 = features.get(f'freq_d{d}_w20', 0)
        # Deviation from expected (positive = overrepresented, negative = underrepresented)
        features[f'mean_reversion_d{d}'] = round(freq_w20 - expected_freq, 4)

    # 15. Consecutive same dozen count in last N spins
    consecutive_same = 0
    for i in range(len(non_zero) - 1, max(len(non_zero) - 11, -1), -1):
        if non_zero[i] == last_d:
            consecutive_same += 1
        else:
            break
    features['consecutive_same_dozen'] = consecutive_same

    # 16. Dozen transition entropy: Entropy of transitions in last 10 spins
    if len(non_zero) >= 4:
        transition_seq = []
        recent_10 = non_zero[-11:] if len(non_zero) >= 11 else non_zero
        for i in range(len(recent_10) - 1):
            transition_seq.append((recent_10[i], recent_10[i + 1]))

        # Count unique transitions
        trans_counts = {}
        for t in transition_seq:
            trans_counts[t] = trans_counts.get(t, 0) + 1

        trans_total = len(transition_seq)
        trans_entropy = 0
        for count in trans_counts.values():
            p = count / max(trans_total, 1)
            if p > 0:
                trans_entropy -= p * math.log2(p)

        features['dozen_transition_entropy'] = round(trans_entropy, 4)
    else:
        features['dozen_transition_entropy'] = 0

    # 17. Weighted gap: Gap weighted by recency (recent gaps matter more)
    for d in [1, 2, 3]:
        weighted_gap = 0.0
        weight_sum = 0.0
        position = 0
        for i in range(len(non_zero) - 1, -1, -1):
            if non_zero[i] == d:
                # Recency weight: more recent positions get higher weight
                weight = 1.0 / (1.0 + position * 0.5)
                weighted_gap += position * weight
                weight_sum += weight
                break
            position += 1
        else:
            # Never found
            weighted_gap = len(non_zero)
            weight_sum = 1.0

        features[f'weighted_gap_d{d}'] = round(weighted_gap / max(weight_sum, 1.0), 4)

    # 18. Hot/cold indicator for each dozen
    # "Hot" = appeared more than expected in recent 10, "Cold" = less than expected
    recent_10 = non_zero[-10:] if len(non_zero) >= 10 else non_zero
    expected_in_10 = len(recent_10) / 3.0
    for d in [1, 2, 3]:
        count_in_10 = recent_10.count(d)
        # Hot = +1, Cold = -1, Neutral = 0
        if count_in_10 > expected_in_10 + 1:
            features[f'hot_cold_d{d}'] = 1
        elif count_in_10 < expected_in_10 - 1:
            features[f'hot_cold_d{d}'] = -1
        else:
            features[f'hot_cold_d{d}'] = 0

    return features


def get_standard_feature_names():
    """
    Generate the standard set of feature names from extract_features().
    Used as a fallback when feature names cannot be loaded from model.
    """
    # Create a dummy sequence long enough to generate all features
    dummy_spins = list(range(0, 37)) * 2  # 0-36 repeated twice = 74 spins
    features = extract_features(dummy_spins)
    if features:
        return sorted([k for k, v in features.items() if isinstance(v, (int, float))])
    return None


def prepare_training_data(spin_data, lookback=20):
    """
    Prepare training data from historical spins.
    Each sample uses the previous N spins to predict the next dozen.

    spin_data: list of {number, dozen, ...}
    lookback: how many previous spins to use as context
    """
    if len(spin_data) < lookback + 1:
        return None, None

    numbers = [s['number'] for s in spin_data]
    dozens = [s['dozen'] for s in spin_data]

    X_list = []
    y_list = []

    for i in range(lookback, len(numbers)):
        context = numbers[i - lookback:i]
        target = dozens[i]

        if target == 0:
            continue  # skip zeros for training

        features = extract_features(context)
        if features is not None:
            # Convert to feature vector (excluding non-numeric keys)
            feature_vec = {k: v for k, v in features.items() if isinstance(v, (int, float))}
            X_list.append(feature_vec)
            y_list.append(target - 1)  # convert to 0-indexed (0,1,2)

    if len(X_list) < 10:
        return None, None

    # Convert to numpy arrays
    feature_names = sorted(X_list[0].keys())
    X = np.array([[sample.get(k, 0) for k in feature_names] for sample in X_list])
    y = np.array(y_list)

    return X, y, feature_names

# =============================================================================
# XGBoost Model Manager
# =============================================================================

class XGBoostModelManager:
    def __init__(self):
        self.model = None
        self.feature_names = None
        self.model_version = "none"
        self.training_accuracy = 0
        self.last_trained = None
        self.training_spins = 0
        self.is_trained = False
        self.model_file_path = None
        self.model_loaded_at = None
        self.hyperparams = {
            'max_depth': 6,
            'learning_rate': 0.1,
            'n_estimators': 100,
            'objective': 'multi:softprob',
            'num_class': 3,
            'subsample': 0.8,
            'colsample_bytree': 0.8,
            'min_child_weight': 3,
            'gamma': 0.1,
            'reg_alpha': 0.1,
            'reg_lambda': 1.0,
        }

        # Consecutive miss tracking for recovery mode
        self.consecutive_misses = 0
        self.last_predicted_dozens = None
        self.last_actual_dozen = None

        # Auto-load the latest model on startup
        self.load_latest_model()

    @staticmethod
    def _version_key(fname):
        """
        Extract version timestamp from filename for sorting.
        xgb_v1780893854.json -> 1780893854 (Unix timestamp)
        """
        try:
            return int(fname.replace('xgb_v', '').replace('.json', '').replace('_features', ''))
        except (ValueError, AttributeError):
            return 0

    def load_latest_model(self):
        """
        Scan MODEL_DIR for .json model files, sort by version timestamp
        extracted from filename (NOT mtime), and load the most recent one.
        If the top model doesn't have a _features.json companion, try the
        next one until we find one WITH features.
        """
        if not SKLEARN_AVAILABLE:
            print("[WARN] Cannot load model: XGBoost not available")
            return False

        try:
            model_files = []
            for fname in os.listdir(MODEL_DIR):
                # Only load XGBoost model files, skip _features.json companion files
                if fname.endswith('.json') and not fname.endswith('_features.json') and fname.startswith('xgb_v'):
                    fpath = os.path.join(MODEL_DIR, fname)
                    model_files.append((fpath, fname))

            if not model_files:
                print("[INFO] No saved model files found in", MODEL_DIR)
                return False

            # FIX 1: Sort by version timestamp from filename, NOT by mtime
            model_files.sort(key=lambda x: self._version_key(x[1]), reverse=True)

            # Try each model in order until we find one with a _features.json companion
            loaded = False
            for latest_path, latest_name in model_files:
                # Check if companion _features.json exists
                feature_names_path = latest_path.replace('.json', '_features.json')
                has_features_companion = os.path.exists(feature_names_path)

                try:
                    model = xgb.XGBClassifier()
                    model.load_model(latest_path)

                    self.model = model
                    self.is_trained = True
                    self.model_file_path = latest_path

                    # Extract model version from filename
                    version = latest_name.replace('.json', '')
                    self.model_version = version
                    self.model_loaded_at = datetime.now().isoformat()

                    # Try to infer last_trained from the filename timestamp
                    try:
                        ts_part = version.replace('xgb_v', '')
                        ts = int(ts_part)
                        self.last_trained = datetime.fromtimestamp(ts).isoformat()
                    except (ValueError, OSError):
                        self.last_trained = datetime.now().isoformat()

                    # Try to load feature names from companion JSON file
                    self.feature_names = None
                    if has_features_companion:
                        try:
                            with open(feature_names_path, 'r') as f:
                                self.feature_names = json.load(f)
                            print(f"[INFO] Loaded feature names from companion file ({len(self.feature_names)} features)")
                        except Exception as e:
                            print(f"[WARN] Could not read feature names file: {e}")

                    # FIX 2: Fall back to extracting feature names from the model booster
                    if not self.feature_names:
                        try:
                            booster = model.get_booster()
                            feature_names_from_model = booster.feature_names
                            if feature_names_from_model:
                                self.feature_names = list(feature_names_from_model)
                                print(f"[INFO] Extracted feature names from booster ({len(self.feature_names)} features)")
                        except Exception:
                            pass

                    # FIX 2 (continued): Final fallback - reconstruct from standard feature set
                    if not self.feature_names:
                        standard_names = get_standard_feature_names()
                        if standard_names:
                            self.feature_names = standard_names
                            print(f"[INFO] Reconstructed feature names from standard feature set ({len(self.feature_names)} features)")
                        else:
                            print(f"[WARN] Could not determine feature names for model {latest_name}")

                    print(f"[INFO] Auto-loaded model: {latest_name} (version timestamp: {self.model_version})")
                    loaded = True
                    break  # Successfully loaded

                except Exception as e:
                    print(f"[WARN] Failed to load model {latest_name}: {e}")
                    continue

            if not loaded:
                print("[ERROR] Could not load any model with features")
                return False

            return True

        except Exception as e:
            print(f"[ERROR] Failed to auto-load model: {e}")
            return False

    def train(self, spin_data, hyperparams=None):
        """Train XGBoost model on historical spin data -- supports UNLIMITED spins"""
        if not SKLEARN_AVAILABLE:
            return {'success': False, 'error': 'XGBoost or sklearn not installed'}

        if hyperparams:
            self.hyperparams.update(hyperparams)

        result = prepare_training_data(spin_data)
        if result is None or result[0] is None:
            return {'success': False, 'error': 'Not enough data for training (need 20+ spins)'}

        X, y, feature_names = result
        self.feature_names = feature_names
        self.training_spins = len(spin_data)

        # Split data
        if len(X) >= 20:
            X_train, X_test, y_train, y_test = train_test_split(
                X, y, test_size=0.2, random_state=42, stratify=y
            )
        else:
            X_train, X_test, y_train, y_test = X, X, y, y

        # ===== ADAPTIVE HYPERPARAMETERS based on dataset size =====
        n_samples = len(X_train)

        if n_samples >= 50000:
            adaptive_n_estimators = 300
            adaptive_max_depth = 8
            adaptive_learning_rate = 0.05
            adaptive_min_child_weight = 5
            use_early_stopping = True
        elif n_samples >= 10000:
            adaptive_n_estimators = 200
            adaptive_max_depth = 7
            adaptive_learning_rate = 0.08
            adaptive_min_child_weight = 4
            use_early_stopping = True
        elif n_samples >= 2000:
            adaptive_n_estimators = 150
            adaptive_max_depth = 6
            adaptive_learning_rate = 0.1
            adaptive_min_child_weight = 3
            use_early_stopping = True
        else:
            adaptive_n_estimators = 100
            adaptive_max_depth = 6
            adaptive_learning_rate = 0.1
            adaptive_min_child_weight = 3
            use_early_stopping = False

        # Override with explicit hyperparams if provided
        n_est = self.hyperparams.get('n_estimators', adaptive_n_estimators)
        max_d = self.hyperparams.get('max_depth', adaptive_max_depth)
        lr = self.hyperparams.get('learning_rate', adaptive_learning_rate)
        mcw = self.hyperparams.get('min_child_weight', adaptive_min_child_weight)

        print(f"[TRAIN] Dataset: {n_samples} samples, {len(feature_names)} features, {self.training_spins} total spins")
        print(f"[TRAIN] Adaptive params: n_estimators={n_est}, max_depth={max_d}, lr={lr}, early_stopping={use_early_stopping}")

        # Train XGBoost
        params = {
            'max_depth': max_d,
            'learning_rate': lr,
            'n_estimators': n_est,
            'objective': self.hyperparams['objective'],
            'num_class': self.hyperparams['num_class'],
            'subsample': self.hyperparams['subsample'],
            'colsample_bytree': self.hyperparams['colsample_bytree'],
            'min_child_weight': mcw,
            'gamma': self.hyperparams['gamma'],
            'reg_alpha': self.hyperparams['reg_alpha'],
            'reg_lambda': self.hyperparams['reg_lambda'],
            'verbosity': 0,
            'use_label_encoder': False,
            'eval_metric': 'mlogloss',
        }

        self.model = xgb.XGBClassifier(**params)

        if use_early_stopping and len(X_test) > 0:
            self.model.fit(
                X_train, y_train,
                eval_set=[(X_test, y_test)],
                verbose=False
            )
        else:
            self.model.fit(X_train, y_train)

        # Evaluate
        y_pred = self.model.predict(X_test)
        accuracy = accuracy_score(y_test, y_pred)
        self.training_accuracy = accuracy

        self.model_version = f"xgb_v{int(time.time())}"
        self.last_trained = datetime.now().isoformat()
        self.is_trained = True
        self.model_loaded_at = datetime.now().isoformat()

        # Save model
        model_path = os.path.join(MODEL_DIR, f'{self.model_version}.json')
        self.model.save_model(model_path)

        # Save feature names as companion file for auto-load
        feature_names_path = model_path.replace('.json', '_features.json')
        try:
            with open(feature_names_path, 'w') as f:
                json.dump(list(feature_names), f)
        except Exception as e:
            print(f"[WARN] Could not save feature names file: {e}")
        self.model_file_path = model_path

        # Get feature importance
        importance = {}
        if hasattr(self.model, 'feature_importances_'):
            for name, imp in zip(feature_names, self.model.feature_importances_):
                importance[name] = round(float(imp), 4)

        # Sort by importance
        sorted_importance = dict(sorted(importance.items(), key=lambda x: x[1], reverse=True)[:15])

        # Classification report
        try:
            report = classification_report(y_test, y_pred, output_dict=True, zero_division=0)
        except:
            report = {}

        return {
            'success': True,
            'model_version': self.model_version,
            'accuracy': round(accuracy, 4),
            'training_spins': self.training_spins,
            'feature_count': len(feature_names),
            'top_features': sorted_importance,
            'classification_report': report,
            'hyperparams': self.hyperparams,
        }

    def predict(self, recent_spins):
        """Predict next dozen probabilities using XGBoost model"""
        if not self.is_trained or self.model is None:
            return None

        features = extract_features(recent_spins)
        if features is None:
            return None

        # Use model feature_names if available, otherwise fall back to stored feature_names
        fn = self.feature_names
        if fn is None:
            return None

        feature_vec = np.array([[features.get(k, 0) for k in fn]])

        # Get probability predictions
        probas = self.model.predict_proba(feature_vec)[0]

        # Sort by probability
        dozen_probas = {d + 1: float(probas[d]) for d in range(3)}  # 1-indexed
        sorted_dozens = sorted(dozen_probas.items(), key=lambda x: x[1], reverse=True)

        # Top 2 dozens
        top2 = [sorted_dozens[0][0], sorted_dozens[1][0]]
        confidence = (sorted_dozens[0][1] + sorted_dozens[1][1]) / 2

        return {
            'predicted_dozens': top2,
            'confidence': round(confidence, 4),
            'dozen_probabilities': {str(k): round(v, 4) for k, v in dozen_probas.items()},
            'model_version': self.model_version,
            'source': 'xgboost',
        }

    def predict_with_adjustments(self, recent_spins, learning_db=None):
        """
        FIX 3: Enhanced prediction with due-dozen boost, miss recovery,
        and confidence calibration.

        1. Gets raw XGBoost predictions
        2. Checks gap_d values - if any dozen has gap > 8, boost its probability
        3. Applies "due dozen" weighting: if a dozen hasn't appeared in a while,
           increase its probability
        4. Implements consecutive miss detection: if the last N predictions were
           misses, apply a "recovery mode" that includes the most due dozen
        5. Calibrates confidence based on recent miss rate from learning DB
        """
        # Get raw XGBoost prediction
        raw_result = self.predict(recent_spins)
        if raw_result is None:
            return None

        # Extract features for adjustment analysis
        features = extract_features(recent_spins)
        if features is None:
            return raw_result

        # Start with raw probabilities
        adjusted_probas = {d: raw_result['dozen_probabilities'].get(str(d), 1/3) for d in [1, 2, 3]}

        adjustments = {
            'due_dozen_boost': {},
            'recovery_mode': False,
            'confidence_calibration': {},
            'final_adjustments': {},
        }

        # --- Step 1: Due dozen boost based on gap analysis ---
        max_gap_dozen = None
        max_gap = 0
        for d in [1, 2, 3]:
            gap = features.get(f'gap_d{d}', 0)
            if gap > max_gap:
                max_gap = gap
                max_gap_dozen = d

            # Boost if gap > 8 (strong due signal)
            if gap > 8:
                boost_factor = min(gap * 0.03, 0.15)  # Cap at 0.15
                adjusted_probas[d] += boost_factor
                adjustments['due_dozen_boost'][d] = {
                    'gap': gap,
                    'boost': round(boost_factor, 4),
                    'reason': f'Gap of {gap} exceeds threshold of 8'
                }
            elif gap > 5:
                # Moderate boost for gap > 5
                boost_factor = gap * 0.01
                adjusted_probas[d] += boost_factor
                adjustments['due_dozen_boost'][d] = {
                    'gap': gap,
                    'boost': round(boost_factor, 4),
                    'reason': f'Gap of {gap} exceeds moderate threshold of 5'
                }

        # --- Step 2: Consecutive miss detection and recovery mode ---
        if learning_db is not None:
            try:
                consecutive_misses = learning_db.get_consecutive_misses(limit=10)
                self.consecutive_misses = consecutive_misses
            except Exception:
                consecutive_misses = self.consecutive_misses
        else:
            consecutive_misses = self.consecutive_misses

        recovery_mode = False
        recovery_dozen = None

        if consecutive_misses >= 2:
            recovery_mode = True
            # Force include the most "due" dozen (highest gap)
            if max_gap_dozen is not None:
                recovery_dozen = max_gap_dozen
                # Strong boost for the due dozen in recovery mode
                recovery_boost = min(0.10 + consecutive_misses * 0.03, 0.25)
                adjusted_probas[recovery_dozen] += recovery_boost
                adjustments['recovery_mode'] = {
                    'active': True,
                    'consecutive_misses': consecutive_misses,
                    'recovery_dozen': recovery_dozen,
                    'boost': round(recovery_boost, 4),
                    'reason': f'Recovery mode: {consecutive_misses} consecutive misses, boosting D{recovery_dozen}'
                }

        # --- Step 3: Confidence calibration based on recent miss rate ---
        confidence_penalty = 0.0
        if learning_db is not None:
            try:
                miss_stats = learning_db.get_recent_miss_rate()
                miss_rate = miss_stats.get('miss_rate', 0)

                if miss_rate > 0.6:
                    confidence_penalty = 0.15
                elif miss_rate > 0.5:
                    confidence_penalty = 0.10
                elif miss_rate > 0.4:
                    confidence_penalty = 0.05

                adjustments['confidence_calibration'] = {
                    'miss_rate': miss_rate,
                    'penalty': confidence_penalty,
                    'reason': f'Miss rate of {miss_rate} triggers penalty of {confidence_penalty}'
                }
            except Exception:
                pass

        # --- Step 4: Normalize probabilities so they sum to ~1 ---
        total_prob = sum(adjusted_probas.values())
        if total_prob > 0:
            adjusted_probas = {d: p / total_prob for d, p in adjusted_probas.items()}

        # --- Step 5: Determine final predicted dozens ---
        sorted_dozens = sorted(adjusted_probas.items(), key=lambda x: x[1], reverse=True)

        # If recovery mode, ensure the recovery dozen is in top 2
        top2 = [sorted_dozens[0][0], sorted_dozens[1][0]]
        if recovery_mode and recovery_dozen is not None and recovery_dozen not in top2:
            # Replace the 2nd prediction with the recovery dozen
            top2[1] = recovery_dozen

        confidence = (sorted_dozens[0][1] + sorted_dozens[1][1]) / 2

        # Apply confidence penalty
        confidence = max(confidence - confidence_penalty, 0.1)

        adjustments['final_adjustments'] = {
            'adjusted_probabilities': {str(d): round(p, 4) for d, p in adjusted_probas.items()},
            'top2_before_recovery': [sorted_dozens[0][0], sorted_dozens[1][0]],
            'recovery_forced': recovery_mode and recovery_dozen not in [sorted_dozens[0][0], sorted_dozens[1][0]],
        }

        return {
            'predicted_dozens': top2,
            'confidence': round(confidence, 4),
            'dozen_probabilities': {str(d): round(p, 4) for d, p in adjusted_probas.items()},
            'model_version': self.model_version,
            'source': 'xgboost_adjusted',
            'adjustments': adjustments,
            'raw_prediction': {
                'predicted_dozens': raw_result['predicted_dozens'],
                'confidence': raw_result['confidence'],
                'dozen_probabilities': raw_result['dozen_probabilities'],
            },
        }

    def predict_ensemble(self, recent_spins, learning_db=None):
        """
        FIX 5: Ensemble prediction combining XGBoost with statistical methods.

        Weights:
        - XGBoost probability: 60%
        - Due-dozen statistical probability: 25%
        - Recent frequency momentum: 15%
        """
        # Get XGBoost-based adjusted prediction
        xgb_result = self.predict_with_adjustments(recent_spins, learning_db)
        if xgb_result is None:
            return None

        # Extract features for statistical calculations
        features = extract_features(recent_spins)
        if features is None:
            # Fall back to adjusted prediction
            return {**xgb_result, 'source': 'ensemble', 'ensemble_weights': {'xgboost': 1.0}}

        dozens_list = [dozen_from_number(s) for s in recent_spins]
        non_zero = [d for d in dozens_list if d != 0]

        # --- Component 1: XGBoost probabilities (60%) ---
        xgb_probas = {d: xgb_result['dozen_probabilities'].get(str(d), 1/3) for d in [1, 2, 3]}

        # --- Component 2: Due-dozen statistical probability (25%) ---
        # Based on gap analysis: the longer the gap, the higher the probability
        due_probas = {}
        total_due_score = 0
        for d in [1, 2, 3]:
            gap = features.get(f'gap_d{d}', 0)
            # Quadratic due score
            due_score = (gap + 1) ** 2
            due_probas[d] = due_score
            total_due_score += due_score

        if total_due_score > 0:
            due_probas = {d: s / total_due_score for d, s in due_probas.items()}
        else:
            due_probas = {d: 1/3 for d in [1, 2, 3]}

        # --- Component 3: Recent frequency momentum (15%) ---
        # Invert recent frequency: dozens that appeared LESS are more "due"
        momentum_probas = {}
        total_inv_freq = 0
        for d in [1, 2, 3]:
            freq = features.get(f'freq_d{d}_w20', 1/3)
            # Invert: low frequency = high momentum probability
            inv_freq = max(1.0 - freq, 0.05)
            momentum_probas[d] = inv_freq
            total_inv_freq += inv_freq

        if total_inv_freq > 0:
            momentum_probas = {d: p / total_inv_freq for d, p in momentum_probas.items()}
        else:
            momentum_probas = {d: 1/3 for d in [1, 2, 3]}

        # --- Combine with weights ---
        w_xgb = 0.60
        w_due = 0.25
        w_momentum = 0.15

        ensemble_probas = {}
        for d in [1, 2, 3]:
            ensemble_probas[d] = (
                w_xgb * xgb_probas[d] +
                w_due * due_probas[d] +
                w_momentum * momentum_probas[d]
            )

        # Normalize
        total_ensemble = sum(ensemble_probas.values())
        if total_ensemble > 0:
            ensemble_probas = {d: p / total_ensemble for d, p in ensemble_probas.items()}

        # Determine top 2
        sorted_ensemble = sorted(ensemble_probas.items(), key=lambda x: x[1], reverse=True)
        top2 = [sorted_ensemble[0][0], sorted_ensemble[1][0]]
        confidence = (sorted_ensemble[0][1] + sorted_ensemble[1][1]) / 2

        # Apply confidence calibration
        if learning_db is not None:
            try:
                miss_stats = learning_db.get_recent_miss_rate()
                miss_rate = miss_stats.get('miss_rate', 0)
                if miss_rate > 0.6:
                    confidence = max(confidence - 0.15, 0.1)
                elif miss_rate > 0.5:
                    confidence = max(confidence - 0.10, 0.1)
                elif miss_rate > 0.4:
                    confidence = max(confidence - 0.05, 0.1)
            except Exception:
                pass

        return {
            'predicted_dozens': top2,
            'confidence': round(confidence, 4),
            'dozen_probabilities': {str(d): round(p, 4) for d, p in ensemble_probas.items()},
            'model_version': self.model_version,
            'source': 'ensemble',
            'ensemble_components': {
                'xgboost': {str(d): round(p, 4) for d, p in xgb_probas.items()},
                'due_dozen': {str(d): round(p, 4) for d, p in due_probas.items()},
                'momentum': {str(d): round(p, 4) for d, p in momentum_probas.items()},
            },
            'ensemble_weights': {
                'xgboost': w_xgb,
                'due_dozen': w_due,
                'momentum': w_momentum,
            },
            'adjustments': xgb_result.get('adjustments', {}),
            'raw_prediction': xgb_result.get('raw_prediction', {}),
        }

    def record_prediction_result(self, predicted_dozens, actual_dozen):
        """
        Track whether the last prediction was a hit or miss,
        for consecutive miss detection.
        """
        if actual_dozen in predicted_dozens:
            self.consecutive_misses = 0
        else:
            self.consecutive_misses += 1
        self.last_predicted_dozens = predicted_dozens
        self.last_actual_dozen = actual_dozen

    def analyze_misses(self, spin_data, predictions):
        """
        Analyze miss patterns using XGBoost feature importance
        to understand WHY predictions missed and HOW to prevent them.
        Enhanced with repeated_misses, prevention_strategies, and confidence_penalty.
        """
        if not self.is_trained or self.model is None:
            return {'error': 'Model not trained yet'}

        # Collect miss samples
        miss_samples = []
        hit_samples = []

        for pred in predictions:
            if pred.get('wasWin') is None:
                continue
            if pred['wasWin']:
                hit_samples.append(pred)
            else:
                miss_samples.append(pred)

        # Feature importance analysis
        importance = {}
        if hasattr(self.model, 'feature_importances_') and self.feature_names:
            for name, imp in zip(self.feature_names, self.model.feature_importances_):
                importance[name] = round(float(imp), 4)

        # Miss pattern analysis
        miss_types = {}
        miss_by_dozen = {1: 0, 2: 0, 3: 0}
        miss_confidence_avg = 0
        miss_contexts = []

        for miss in miss_samples:
            # Categorize miss type
            conf = miss.get('confidence', 0.5)
            if conf > 0.7:
                miss_type = 'overconfident'
            elif miss.get('patternType', '') == 'noise':
                miss_type = 'noise'
            else:
                miss_type = 'wrong-dozen'

            miss_types[miss_type] = miss_types.get(miss_type, 0) + 1
            actual = miss.get('actualDozen', 0)
            if actual in miss_by_dozen:
                miss_by_dozen[actual] += 1
            miss_confidence_avg += conf

            # Build a context signature for repeated miss detection
            predicted = miss.get('predictedDozens', [])
            if isinstance(predicted, str):
                try:
                    predicted = json.loads(predicted)
                except:
                    predicted = []
            context_sig = f"pred:{sorted(predicted)}-actual:{actual}-type:{miss_type}"
            miss_contexts.append({
                'signature': context_sig,
                'confidence': conf,
                'actual_dozen': actual,
                'predicted_dozens': predicted,
                'miss_type': miss_type,
            })

        if len(miss_samples) > 0:
            miss_confidence_avg /= len(miss_samples)

        # Detect repeated misses (same context signature appearing more than once)
        sig_counts = {}
        for ctx in miss_contexts:
            sig = ctx['signature']
            sig_counts[sig] = sig_counts.get(sig, 0) + 1

        repeated_misses = []
        for sig, count in sig_counts.items():
            if count >= 2:
                representative = next(c for c in miss_contexts if c['signature'] == sig)
                repeated_misses.append({
                    'pattern': sig,
                    'occurrence_count': count,
                    'actual_dozen': representative['actual_dozen'],
                    'predicted_dozens': representative['predicted_dozens'],
                    'miss_type': representative['miss_type'],
                    'avg_confidence': round(
                        sum(c['confidence'] for c in miss_contexts if c['signature'] == sig) / count, 4
                    ),
                })

        # Sort by occurrence count descending
        repeated_misses.sort(key=lambda x: x['occurrence_count'], reverse=True)

        # Generate prevention strategies
        prevention_strategies = self._generate_prevention_strategies(
            miss_types, miss_by_dozen, repeated_misses, miss_confidence_avg, importance
        )

        # Calculate confidence penalty based on recent performance
        confidence_penalty = self._calculate_confidence_penalty(
            len(miss_samples), len(hit_samples), miss_types, miss_confidence_avg
        )

        # Original prevention recommendations (kept for backwards compatibility)
        recommendations = []

        if miss_types.get('overconfident', 0) > 3:
            recommendations.append({
                'rule': 'REDUCE CONFIDENCE',
                'reason': f'{miss_types["overconfident"]} overconfident misses detected',
                'action': 'Apply confidence penalty of -0.1 when confidence > 0.7',
                'priority': 'high',
            })

        cold_dozen = min(miss_by_dozen, key=miss_by_dozen.get)
        if miss_by_dozen[cold_dozen] < len(miss_samples) * 0.2:
            recommendations.append({
                'rule': f'BOOST DOZEN {cold_dozen}',
                'reason': f'Dozen {cold_dozen} is underrepresented in misses (only {miss_by_dozen[cold_dozen]} times actual)',
                'action': f'Include D{cold_dozen} more often in predictions',
                'priority': 'medium',
            })

        hot_miss_dozen = max(miss_by_dozen, key=miss_by_dozen.get)
        if miss_by_dozen[hot_miss_dozen] > len(miss_samples) * 0.5:
            recommendations.append({
                'rule': f'AVOID PREDICTING AGAINST D{hot_miss_dozen}',
                'reason': f'Dozen {hot_miss_dozen} appears in {miss_by_dozen[hot_miss_dozen]} misses as actual result',
                'action': f'Always include D{hot_miss_dozen} in predicted dozens',
                'priority': 'high',
            })

        return {
            'total_misses': len(miss_samples),
            'total_hits': len(hit_samples),
            'miss_rate': len(miss_samples) / max(len(miss_samples) + len(hit_samples), 1),
            'miss_types': miss_types,
            'miss_by_actual_dozen': miss_by_dozen,
            'avg_miss_confidence': round(miss_confidence_avg, 4),
            'top_features': dict(sorted(importance.items(), key=lambda x: x[1], reverse=True)[:10]),
            'recommendations': recommendations,
            # Enhanced fields
            'repeated_misses': repeated_misses,
            'prevention_strategies': prevention_strategies,
            'confidence_penalty': confidence_penalty,
        }

    def _generate_prevention_strategies(self, miss_types, miss_by_dozen, repeated_misses,
                                         avg_miss_confidence, importance):
        """Generate specific actionable prevention strategies based on miss analysis."""
        strategies = []

        # Strategy 1: Overconfidence guard
        if miss_types.get('overconfident', 0) >= 2:
            strategies.append({
                'id': 'overconfidence_guard',
                'name': 'Overconfidence Guard',
                'description': 'When model confidence exceeds 0.7, apply a penalty to reduce false certainty',
                'action': f'Reduce confidence by 0.1-0.15 when raw confidence > 0.7. {miss_types.get("overconfident", 0)} overconfident misses detected.',
                'severity': 'high' if miss_types.get('overconfident', 0) >= 5 else 'medium',
            })

        # Strategy 2: Streak divergence detection
        streak_features = [k for k in importance.keys() if 'streak' in k and importance[k] > 0.02]
        if streak_features:
            strategies.append({
                'id': 'streak_divergence',
                'name': 'Streak Divergence Detection',
                'description': 'Long streaks of the same dozen may indicate an upcoming break',
                'action': 'When current_streak >= 3, consider hedging by including the most "due" dozen in predictions.',
                'severity': 'medium',
            })

        # Strategy 3: Gap-based hedging
        gap_features = [k for k in importance.keys() if 'gap_d' in k and importance[k] > 0.02]
        if gap_features:
            strategies.append({
                'id': 'gap_hedging',
                'name': 'Gap-Based Hedging',
                'description': 'Dozens with large gaps are statistically more likely to appear',
                'action': 'If gap_d{N} > 8 for any dozen, force include that dozen in top-2 predictions regardless of model output.',
                'severity': 'medium',
            })

        # Strategy 4: Repeated pattern avoidance
        if repeated_misses:
            top_repeated = repeated_misses[0]
            strategies.append({
                'id': 'repeated_pattern_avoidance',
                'name': 'Repeated Pattern Avoidance',
                'description': 'Specific miss patterns are recurring and should be actively avoided',
                'action': f'Pattern "{top_repeated["pattern"]}" occurred {top_repeated["occurrence_count"]} times. When this context arises, adjust predictions to include D{top_repeated["actual_dozen"]}.',
                'severity': 'high' if top_repeated['occurrence_count'] >= 3 else 'medium',
            })

        # Strategy 5: Entropy awareness
        entropy_importance = importance.get('entropy_normalized', 0)
        if entropy_importance > 0.03:
            strategies.append({
                'id': 'entropy_awareness',
                'name': 'Entropy-Aware Prediction',
                'description': 'High entropy periods are harder to predict; reduce bet sizes accordingly',
                'action': 'When entropy_normalized > 0.85 (near uniform distribution), reduce confidence or skip predictions.',
                'severity': 'low',
            })

        # Strategy 6: Hot dozen respect
        max_miss_dozen = max(miss_by_dozen, key=miss_by_dozen.get)
        total_misses = sum(miss_by_dozen.values())
        if total_misses > 0 and miss_by_dozen[max_miss_dozen] / max(total_misses, 1) > 0.45:
            strategies.append({
                'id': 'hot_dozen_respect',
                'name': f'Hot Dozen Respect (D{max_miss_dozen})',
                'description': f'Dozen {max_miss_dozen} is the most common actual result in misses, meaning we often fail to predict it',
                'action': f'Always include D{max_miss_dozen} in predicted dozens until its miss share drops below 35%.',
                'severity': 'high',
            })

        # Strategy 7: Noise filtering
        if miss_types.get('noise', 0) >= 3:
            strategies.append({
                'id': 'noise_filter',
                'name': 'Noise Pattern Filter',
                'description': 'Random/noise patterns are causing predictable misses',
                'action': 'When patternType is "noise", reduce prediction confidence by 0.2 or skip the prediction entirely.',
                'severity': 'medium',
            })

        # If no strategies generated, add a default
        if not strategies:
            strategies.append({
                'id': 'default_caution',
                'name': 'Default Caution',
                'description': 'Insufficient data for specific strategies; apply general caution',
                'action': 'Maintain moderate confidence levels and diversify predicted dozens.',
                'severity': 'low',
            })

        return strategies

    def _calculate_confidence_penalty(self, total_misses, total_hits, miss_types, avg_miss_confidence):
        """
        Calculate a recommended confidence penalty based on recent performance.
        Returns a value between 0.0 and 0.3.
        """
        total = total_misses + total_hits
        if total == 0:
            return 0.0

        penalty = 0.0

        # Factor 1: Overall miss rate penalty
        miss_rate = total_misses / total
        if miss_rate > 0.7:
            penalty += 0.15
        elif miss_rate > 0.5:
            penalty += 0.10
        elif miss_rate > 0.4:
            penalty += 0.05

        # Factor 2: Overconfidence penalty
        overconfident_count = miss_types.get('overconfident', 0)
        if overconfident_count >= 5:
            penalty += 0.10
        elif overconfident_count >= 3:
            penalty += 0.05

        # Factor 3: High average miss confidence (model is confident but wrong)
        if avg_miss_confidence > 0.7:
            penalty += 0.05

        # Cap at 0.3
        penalty = min(round(penalty, 2), 0.3)

        return penalty

    def get_status(self):
        """Get current model status with persistence info"""
        return {
            'is_trained': self.is_trained,
            'model_version': self.model_version,
            'training_accuracy': self.training_accuracy,
            'last_trained': self.last_trained,
            'training_spins': self.training_spins,
            'feature_count': len(self.feature_names) if self.feature_names else 0,
            'hyperparams': self.hyperparams,
            # Persistence info
            'model_file_path': self.model_file_path,
            'model_loaded_at': self.model_loaded_at,
            'model_dir': MODEL_DIR,
            # Miss tracking
            'consecutive_misses': self.consecutive_misses,
        }


# =============================================================================
# Flask App
# =============================================================================

app = Flask(__name__)
CORS(app)

model_manager = XGBoostModelManager()
learning_db = LearningDB(DB_PATH)

@app.route('/api/status', methods=['GET'])
def status():
    """Get service status"""
    return jsonify({
        'status': 'ok',
        'service': 'XGBoost Roulette AI Service',
        'version': '3.0.0',
        'port': PORT,
        'xgboost_available': SKLEARN_AVAILABLE,
        'model': model_manager.get_status(),
        'learning_db': {
            'path': DB_PATH,
            'session_count': learning_db.get_session_count(),
            'recent_miss_rate': learning_db.get_recent_miss_rate(),
        },
        'timestamp': datetime.now().isoformat(),
    })

@app.route('/api/train', methods=['POST'])
def train():
    """Train XGBoost model on historical spin data"""
    try:
        data = request.json
        spins = data.get('spins', [])
        hyperparams = data.get('hyperparams', None)

        if len(spins) < 20:
            return jsonify({
                'success': False,
                'error': f'Need at least 20 spins for training, got {len(spins)}',
            })

        result = model_manager.train(spins, hyperparams)

        # Save training log
        if result.get('success'):
            log_path = os.path.join(DATA_DIR, f'training_log_{int(time.time())}.json')
            with open(log_path, 'w') as f:
                json.dump(result, f, indent=2, default=str)

        return jsonify(result)

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/predict', methods=['POST'])
def predict():
    """Get XGBoost prediction for next spin (with due-dozen boost & miss recovery)"""
    try:
        data = request.json
        recent_spins = data.get('recentSpins', [])

        if not recent_spins:
            return jsonify({
                'success': False,
                'error': 'No recent spins provided',
            })

        # FIX 3: Use predict_with_adjustments instead of plain predict
        result = model_manager.predict_with_adjustments(recent_spins, learning_db)

        if result is None:
            return jsonify({
                'success': False,
                'error': 'Model not trained or insufficient context',
            })

        return jsonify({'success': True, **result})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/predict-raw', methods=['POST'])
def predict_raw():
    """Get raw XGBoost prediction without adjustments (backward compat)"""
    try:
        data = request.json
        recent_spins = data.get('recentSpins', [])

        if not recent_spins:
            return jsonify({
                'success': False,
                'error': 'No recent spins provided',
            })

        result = model_manager.predict(recent_spins)

        if result is None:
            return jsonify({
                'success': False,
                'error': 'Model not trained or insufficient context',
            })

        return jsonify({'success': True, **result})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/predict-ensemble', methods=['POST'])
def predict_ensemble():
    """
    FIX 5: Ensemble prediction combining XGBoost with statistical methods.
    Weights: XGBoost 60%, Due-dozen 25%, Momentum 15%
    """
    try:
        data = request.json
        recent_spins = data.get('recentSpins', [])

        if not recent_spins:
            return jsonify({
                'success': False,
                'error': 'No recent spins provided',
            })

        result = model_manager.predict_ensemble(recent_spins, learning_db)

        if result is None:
            return jsonify({
                'success': False,
                'error': 'Model not trained or insufficient context',
            })

        return jsonify({'success': True, **result})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/analyze-misses', methods=['POST'])
def analyze_misses():
    """Analyze miss patterns to prevent future misses (enhanced)"""
    try:
        data = request.json
        spins = data.get('spins', [])
        predictions = data.get('predictions', [])
        session_id = data.get('sessionId', f'session_{int(time.time())}')

        result = model_manager.analyze_misses(spins, predictions)

        # Record misses and hits to the learning DB
        for pred in predictions:
            if pred.get('wasWin') is None:
                continue
            predicted_dozens = pred.get('predictedDozens', [])
            if isinstance(predicted_dozens, str):
                try:
                    predicted_dozens = json.loads(predicted_dozens)
                except:
                    predicted_dozens = []
            actual_dozen = pred.get('actualDozen', 0)
            confidence = pred.get('confidence', 0.5)

            if pred['wasWin']:
                learning_db.record_hit(
                    session_id=session_id,
                    predicted_dozens=predicted_dozens,
                    actual_dozen=actual_dozen,
                    confidence=confidence,
                )
            else:
                conf = confidence
                if conf > 0.7:
                    miss_type = 'overconfident'
                elif pred.get('patternType', '') == 'noise':
                    miss_type = 'noise'
                else:
                    miss_type = 'wrong-dozen'

                learning_db.record_miss(
                    session_id=session_id,
                    predicted_dozens=predicted_dozens,
                    actual_dozen=actual_dozen,
                    confidence=confidence,
                    miss_type=miss_type,
                )

        # Update session summary
        total_preds = len([p for p in predictions if p.get('wasWin') is not None])
        total_hits = len([p for p in predictions if p.get('wasWin') is True])
        total_misses_calc = len([p for p in predictions if p.get('wasWin') is False])
        avg_conf = 0
        if predictions:
            confs = [p.get('confidence', 0) for p in predictions if p.get('confidence') is not None]
            avg_conf = sum(confs) / len(confs) if confs else 0
        learning_db.update_session_summary(
            session_id=session_id,
            total_predictions=total_preds,
            total_hits=total_hits,
            total_misses=total_misses_calc,
            avg_confidence=round(avg_conf, 4),
            model_version=model_manager.model_version,
        )

        return jsonify({'success': True, **result})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/cross-session-analysis', methods=['POST'])
def cross_session_analysis():
    """
    Analyze which miss patterns repeat across sessions and provide
    recommendations for preventing repeated misses, including feature
    importance from the XGBoost model.
    """
    try:
        data = request.json
        historical_spins = data.get('historicalSpins', [])
        predictions = data.get('predictions', [])
        session_id = data.get('sessionId', f'cross_{int(time.time())}')

        # 1. Get repeated miss patterns from DB
        repeated_patterns = learning_db.get_repeated_miss_patterns()

        # 2. Get recent miss rate stats
        miss_stats = learning_db.get_recent_miss_rate()

        # 3. Get existing cross-session rules
        existing_rules = learning_db.get_all_rules()

        # 4. Feature importance from the model (for the patterns)
        feature_importance = {}
        if model_manager.is_trained and hasattr(model_manager.model, 'feature_importances_') and model_manager.feature_names:
            for name, imp in zip(model_manager.feature_names, model_manager.model.feature_importances_):
                feature_importance[name] = round(float(imp), 4)

        # Sort and take top features
        sorted_features = dict(
            sorted(feature_importance.items(), key=lambda x: x[1], reverse=True)[:20]
        )

        # 5. Analyze current predictions for cross-session patterns
        current_miss_signatures = {}
        for pred in predictions:
            if pred.get('wasWin') is False:
                predicted = pred.get('predictedDozens', [])
                if isinstance(predicted, str):
                    try:
                        predicted = json.loads(predicted)
                    except:
                        predicted = []
                actual = pred.get('actualDozen', 0)
                conf = pred.get('confidence', 0.5)
                miss_type = 'overconfident' if conf > 0.7 else ('noise' if pred.get('patternType') == 'noise' else 'wrong-dozen')

                sig = f"d{actual}-type:{miss_type}"
                current_miss_signatures[sig] = current_miss_signatures.get(sig, 0) + 1

        # 6. Generate cross-session recommendations
        recommendations = []

        # Check if current session repeats known patterns
        for pattern in repeated_patterns:
            actual_d = pattern.get('actual_dozen', 0)
            m_type = pattern.get('miss_type', '')
            count = pattern.get('count', 0)
            sessions = pattern.get('sessions', '')
            session_count = len(sessions.split(',')) if sessions else 1

            recommendations.append({
                'type': 'repeated_pattern',
                'pattern': f'Dozen {actual_d} misses with type "{m_type}"',
                'occurrences': count,
                'across_sessions': session_count,
                'recommendation': f'Always include D{actual_d} in predictions when {m_type} conditions are detected. This pattern has repeated across {session_count} session(s).',
                'priority': 'high' if session_count >= 3 else 'medium',
            })

        # General recommendations based on miss stats
        if miss_stats['miss_rate'] > 0.5:
            recommendations.append({
                'type': 'high_miss_rate',
                'pattern': f'Overall miss rate of {miss_stats["miss_rate"]}',
                'occurrences': miss_stats['total_misses'],
                'across_sessions': learning_db.get_session_count(),
                'recommendation': 'Consider retraining the model with more data or adjusting hyperparameters. Current miss rate exceeds 50%.',
                'priority': 'high',
            })

        if miss_stats['avg_miss_confidence'] > 0.65:
            recommendations.append({
                'type': 'overconfidence',
                'pattern': f'Average miss confidence of {miss_stats["avg_miss_confidence"]}',
                'occurrences': miss_stats['total_misses'],
                'across_sessions': learning_db.get_session_count(),
                'recommendation': 'Apply a confidence penalty of 0.1-0.15 to all predictions. The model is frequently wrong when confident.',
                'priority': 'high',
            })

        # 7. Record new cross-session rules for significant patterns
        for sig, count in current_miss_signatures.items():
            if count >= 2:
                learning_db.upsert_cross_session_rule(
                    rule_type='repeated_miss_context',
                    pattern_signature=sig,
                    description=f'Miss pattern {sig} appeared {count} times in session {session_id}',
                    priority='high' if count >= 4 else 'medium',
                )

        # 8. Build response
        result = {
            'session_id': session_id,
            'analysis_timestamp': datetime.now().isoformat(),
            'miss_statistics': miss_stats,
            'repeated_patterns': repeated_patterns,
            'current_session_miss_signatures': current_miss_signatures,
            'existing_rules': existing_rules,
            'recommendations': recommendations,
            'feature_importance': sorted_features,
            'model_version': model_manager.model_version,
            'model_is_trained': model_manager.is_trained,
        }

        return jsonify({'success': True, **result})

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/feature-importance', methods=['GET'])
def feature_importance():
    """Get feature importance from trained model"""
    if not model_manager.is_trained:
        return jsonify({'success': False, 'error': 'Model not trained'})

    importance = {}
    if hasattr(model_manager.model, 'feature_importances_'):
        for name, imp in zip(model_manager.feature_names, model_manager.model.feature_importances_):
            importance[name] = round(float(imp), 4)

    sorted_imp = dict(sorted(importance.items(), key=lambda x: x[1], reverse=True))

    return jsonify({
        'success': True,
        'feature_importance': sorted_imp,
        'model_version': model_manager.model_version,
    })

@app.route('/api/retrain', methods=['POST'])
def retrain():
    """Force retrain model with latest data"""
    try:
        data = request.json
        spins = data.get('spins', [])
        hyperparams = data.get('hyperparams', None)

        result = model_manager.train(spins, hyperparams)
        return jsonify(result)

    except Exception as e:
        return jsonify({'success': False, 'error': str(e)})

@app.route('/api/model-info', methods=['GET'])
def model_info():
    """Get detailed model information"""
    status = model_manager.get_status()

    if model_manager.is_trained and hasattr(model_manager.model, 'get_booster'):
        booster = model_manager.model.get_booster()
        num_trees = booster.num_boosted_rounds()
        status['num_trees'] = num_trees

    return jsonify({
        'success': True,
        'model': status,
    })

# =============================================================================
# Main
# =============================================================================

if __name__ == '__main__':
    print("=" * 60)
    print("  XGBoost Roulette AI Prediction Service v3.0")
    print("=" * 60)
    print(f"  Port: {PORT}")
    print(f"  XGBoost Available: {SKLEARN_AVAILABLE}")
    print(f"  Model Directory: {MODEL_DIR}")
    print(f"  Data Directory: {DATA_DIR}")
    print(f"  Learning DB: {DB_PATH}")
    print(f"  Auto-loaded model: {model_manager.model_version}")
    print(f"  Feature names available: {model_manager.feature_names is not None}")
    if model_manager.feature_names:
        print(f"  Feature count: {len(model_manager.feature_names)}")
    print("=" * 60)
    print(f"  Server URL: http://localhost:{PORT}")
    print("  Endpoints:")
    print("    POST /api/predict          - Adjusted XGBoost prediction")
    print("    POST /api/predict-raw      - Raw XGBoost prediction (no adjustments)")
    print("    POST /api/predict-ensemble - Ensemble prediction (XGBoost + stats)")
    print("    POST /api/train            - Train model")
    print("    POST /api/retrain          - Force retrain")
    print("    POST /api/analyze-misses   - Analyze miss patterns")
    print("    POST /api/cross-session-analysis - Cross-session analysis")
    print("    GET  /api/status           - Service status")
    print("    GET  /api/feature-importance - Feature importance")
    print("    GET  /api/model-info       - Model details")
    print("=" * 60)

    app.run(host='0.0.0.0', port=PORT, debug=False)
