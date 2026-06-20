// =============================================================================
// Supabase Client - Server-side only (uses service role key)
// =============================================================================
// This client uses the SERVICE ROLE KEY which bypasses RLS.
// NEVER expose this client or the service role key to the browser.
// =============================================================================

import { createClient, SupabaseClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

if (!supabaseUrl || !supabaseServiceKey) {
  console.error('[Supabase] Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY environment variables!');
}

// Singleton pattern for server-side Supabase client
const globalForSupabase = globalThis as unknown as {
  supabase: SupabaseClient | undefined;
};

export const supabase: SupabaseClient = globalForSupabase.supabase ?? createClient(
  supabaseUrl,
  supabaseServiceKey,
  {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
    db: {
      schema: 'public',
    },
    global: {
      headers: {
        // Supabase service role key bypasses RLS
        // No additional headers needed
      },
    },
  }
);

// Cache client in development to prevent hot-reload issues
if (process.env.NODE_ENV !== 'production') {
  globalForSupabase.supabase = supabase;
}

export default supabase;
