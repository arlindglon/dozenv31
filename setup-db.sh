#!/usr/bin/env bash
# =============================================================================
# Roulette AI Database Setup Script
# =============================================================================
# Usage:
#   ./setup-db.sh local    — Set up for LOCAL/OFFLINE use (SQLite)
#   ./setup-db.sh cloud    — Set up for VERCEL/CLOUD use (PostgreSQL)
#   ./setup-db.sh status   — Show current database configuration
# =============================================================================

set -e

SCHEMA_DIR="$(cd "$(dirname "$0")" && pwd)/prisma"
MAIN_SCHEMA="$SCHEMA_DIR/schema.prisma"
SQLITE_SCHEMA="$SCHEMA_DIR/schema.sqlite.prisma"
PG_SCHEMA="$SCHEMA_DIR/schema.postgresql.prisma"
ENV_FILE="$(cd "$(dirname "$0")" && pwd)/.env"

show_status() {
  if [ ! -f "$MAIN_SCHEMA" ]; then
    echo "❌ No schema.prisma found!"
    return
  fi
  
  PROVIDER=$(grep 'provider = ' "$MAIN_SCHEMA" | grep -v 'prisma-client' | head -1 | sed 's/.*provider = "\(.*\)".*/\1/')
  DB_URL=$(grep '^DATABASE_URL=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-)
  
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "  🎰 Roulette AI Database Configuration"
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
  echo "  Provider:  $PROVIDER"
  echo "  URL:       $DB_URL"
  
  if [ "$PROVIDER" = "sqlite" ]; then
    echo "  Mode:      🖥️  LOCAL (offline compatible)"
    echo "  Vercel:    ❌ Will NOT work on Vercel"
  elif [ "$PROVIDER" = "postgresql" ]; then
    echo "  Mode:      ☁️  CLOUD (Vercel compatible)"
    echo "  Vercel:    ✅ Will work on Vercel"
  fi
  echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
}

setup_local() {
  echo "🖥️  Setting up for LOCAL/OFFLINE use (SQLite)..."
  
  if [ ! -f "$SQLITE_SCHEMA" ]; then
    echo "❌ SQLite schema not found at: $SQLITE_SCHEMA"
    exit 1
  fi
  
  # Copy SQLite schema
  cp "$SQLITE_SCHEMA" "$MAIN_SCHEMA"
  echo "✅ Copied SQLite schema"
  
  # Update .env file
  if [ -f "$ENV_FILE" ]; then
    # Replace DATABASE_URL with SQLite
    if grep -q '^DATABASE_URL=' "$ENV_FILE"; then
      sed -i 's|^DATABASE_URL=.*|DATABASE_URL=file:./db/custom.db|' "$ENV_FILE"
    else
      echo 'DATABASE_URL=file:./db/custom.db' >> "$ENV_FILE"
    fi
  else
    echo 'DATABASE_URL=file:./db/custom.db' > "$ENV_FILE"
  fi
  echo "✅ Updated .env with SQLite URL"
  
  # Generate Prisma client
  npx prisma generate
  echo "✅ Generated Prisma client for SQLite"
  
  # Push schema to database
  npx prisma db push
  echo "✅ Pushed schema to SQLite database"
  
  echo ""
  echo "🎉 LOCAL setup complete! Run 'bun run dev' to start."
  echo "   ⚠️  This will NOT work on Vercel. Use './setup-db.sh cloud' for Vercel."
}

setup_cloud() {
  echo "☁️  Setting up for VERCEL/CLOUD use (PostgreSQL)..."
  
  if [ ! -f "$PG_SCHEMA" ]; then
    echo "❌ PostgreSQL schema not found at: $PG_SCHEMA"
    exit 1
  fi
  
  # Copy PostgreSQL schema
  cp "$PG_SCHEMA" "$MAIN_SCHEMA"
  echo "✅ Copied PostgreSQL schema"
  
  # Check if DATABASE_URL is already set to PostgreSQL
  CURRENT_URL=$(grep '^DATABASE_URL=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-)
  if echo "$CURRENT_URL" | grep -q "postgresql"; then
    echo "✅ .env already has PostgreSQL URL: $CURRENT_URL"
  else
    echo ""
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo "  📋 You need a PostgreSQL database!"
    echo "━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━"
    echo ""
    echo "  Get a FREE PostgreSQL database from:"
    echo "    • Neon:        https://neon.tech (Recommended)"
    echo "    • Supabase:    https://supabase.com"
    echo "    • Vercel:      https://vercel.com/storage/postgres"
    echo ""
    echo "  After creating a database, update your .env file:"
    echo "    DATABASE_URL=postgresql://user:pass@ep-xxx-pooler.neon.tech/dbname?sslmode=require"
    echo ""
    echo "  ⚡ Use the POOLER URL for best performance on Vercel!"
    echo ""
    read -p "  Enter your PostgreSQL URL (or press Enter to skip): " PG_URL
    
    if [ -n "$PG_URL" ]; then
      if [ -f "$ENV_FILE" ]; then
        if grep -q '^DATABASE_URL=' "$ENV_FILE"; then
          sed -i "s|^DATABASE_URL=.*|DATABASE_URL=$PG_URL|" "$ENV_FILE"
        else
          echo "DATABASE_URL=$PG_URL" >> "$ENV_FILE"
        fi
      else
        echo "DATABASE_URL=$PG_URL" > "$ENV_FILE"
      fi
      echo "✅ Updated .env with PostgreSQL URL"
    else
      echo "⚠️  Skipped DATABASE_URL update. Please set it manually in .env"
    fi
  fi
  
  # Generate Prisma client
  npx prisma generate
  echo "✅ Generated Prisma client for PostgreSQL"
  
  # Try to push schema if URL is set
  CURRENT_URL=$(grep '^DATABASE_URL=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-)
  if echo "$CURRENT_URL" | grep -q "postgresql"; then
    echo "🔄 Pushing schema to PostgreSQL database..."
    npx prisma db push || echo "⚠️  Schema push failed. Make sure DATABASE_URL is correct."
    echo "✅ Pushed schema to PostgreSQL database"
  else
    echo "⚠️  Skipping schema push (no PostgreSQL URL configured)"
    echo "   Run 'npx prisma db push' after setting DATABASE_URL"
  fi
  
  echo ""
  echo "🎉 CLOUD setup complete!"
  echo "   📋 Don't forget to set DATABASE_URL in Vercel Dashboard → Settings → Environment Variables"
  echo "   🚀 Deploy with: git push (or vercel deploy)"
}

# Main
case "${1:-status}" in
  local)
    setup_local
    ;;
  cloud)
    setup_cloud
    ;;
  status)
    show_status
    ;;
  *)
    echo "Usage: ./setup-db.sh [local|cloud|status]"
    echo ""
    echo "  local  — Set up SQLite for LOCAL/OFFLINE use"
    echo "  cloud  — Set up PostgreSQL for VERCEL/CLOUD use"
    echo "  status — Show current database configuration"
    exit 1
    ;;
esac
