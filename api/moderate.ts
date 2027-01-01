import type { Request, Response } from 'express';
import { createClient } from '@supabase/supabase-js';

// Debug logging for environment variables
const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';

console.log('[Moderation] Supabase config:', {
  url: supabaseUrl,
  keySource: process.env.SUPABASE_SERVICE_ROLE_KEY ? 'SERVICE_ROLE' : (process.env.SUPABASE_ANON_KEY ? 'ANON' : 'VITE_ANON'),
  keyLength: supabaseKey.length,
  keyPrefix: supabaseKey.substring(0, 20) + '...'
});

const supabase = createClient(supabaseUrl, supabaseKey);

// Admins only (1 Jan 2027): this route edits, publishes and permanently deletes articles with the
// service role, and had no check on who was asking. Same rule as comms-blkout api/_auth.ts: a
// Supabase session, verified by Supabase, whose email is in ADMIN_EMAILS. Fails closed.
const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || 'rob@blkoutuk.com').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);

async function refusal(authHeader: string | undefined): Promise<{ status: number; error: string } | null> {
  const anonKey = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY || '';
  if (!supabaseUrl || !anonKey) return { status: 500, error: 'Server misconfigured' };
  const token = authHeader?.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) return { status: 401, error: 'Sign in required' };
  try {
    const r = await fetch(`${supabaseUrl}/auth/v1/user`, {
      headers: { apikey: anonKey, Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(8000),
    });
    const user: any = r.ok ? await r.json() : null;
    if (!user?.id) return { status: 401, error: 'Sign in required' };
    return ADMIN_EMAILS.includes(String(user.email || '').toLowerCase()) ? null : { status: 403, error: 'Admin access only' };
  } catch (error) {
    console.error('[Moderation] Could not verify the session:', error);
    return { status: 401, error: 'Sign in required' };
  }
}

export default async function handler(req: Request, res: Response) {
  // CORS headers
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  if (req.method === 'POST') {
    const refused = await refusal(req.headers.authorization);
    if (refused) return res.status(refused.status).json({ success: false, error: refused.error });

    try {
      const { action, itemId, edits } = req.body;

      if (action === 'edit') {
        // Build update object with only defined fields
        const updateData: any = {
          updated_at: new Date().toISOString(),
        };

        if (edits.title !== undefined) updateData.title = edits.title;
        if (edits.excerpt !== undefined) updateData.excerpt = edits.excerpt;
        if (edits.content !== undefined) updateData.content = edits.content;
        if (edits.category !== undefined) updateData.category = edits.category;
        if (edits.url !== undefined) updateData.source_url = edits.url;

        console.log('Updating newsroom article:', itemId, updateData);

        // Update news_articles with edits
        const { error: updateError } = await supabase
          .from('news_articles')
          .update(updateData)
          .eq('id', itemId);

        if (updateError) {
          console.error('Edit error:', updateError);
          return res.status(500).json({
            success: false,
            error: updateError.message,
          });
        }

        return res.status(200).json({
          success: true,
          message: 'Article updated successfully',
        });
      }

      if (action === 'approve') {
        // Articles ingested before the fetch-news period fix (or during a window
        // with no active period) carry no voting_period_id. Publishing one of those
        // would put it live but unvotable — /api/vote rejects articles whose period
        // isn't active. So stamp the current period on approval if it's missing.
        const { data: existing } = await supabase
          .from('news_articles')
          .select('voting_period_id')
          .eq('id', itemId)
          .maybeSingle();

        const publishUpdate: Record<string, unknown> = {
          status: 'published',
          published: true,
          published_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };

        if (!existing?.voting_period_id) {
          const { data: activePeriod } = await supabase
            .from('voting_periods')
            .select('id')
            .eq('status', 'active')
            .order('period_number', { ascending: false })
            .limit(1)
            .maybeSingle();
          if (activePeriod?.id) {
            publishUpdate.voting_period_id = activePeriod.id;
          } else {
            console.warn(`[Moderate] Publishing ${itemId} with no active voting period — it will not be votable.`);
          }
        }

        const { error: updateError } = await supabase
          .from('news_articles')
          .update(publishUpdate)
          .eq('id', itemId);

        if (updateError) {
          console.error('Approve error:', updateError);
          return res.status(500).json({
            success: false,
            error: updateError.message,
          });
        }

        return res.status(200).json({
          success: true,
          message: 'Article approved and published',
        });
      }

      // Editorial pick — what a moderator sets when the vote did not separate
      // the field. Deliberate human curation, and the digest prefers it over a
      // date window (see api/top-stories.ts, source: 'editorial-pick').
      if (action === 'feature' || action === 'unfeature') {
        const { data, error } = await supabase
          .from('news_articles')
          .update({ is_featured: action === 'feature' })
          .eq('id', articleId)
          .select('id, title, is_featured, voting_period_id')
          .single();

        if (error) {
          console.error(`Error on ${action}:`, error);
          return res.status(500).json({ success: false, error: `Failed to ${action} article` });
        }
        if (!data) {
          return res.status(404).json({ success: false, error: 'Article not found' });
        }

        return res.status(200).json({
          success: true,
          action,
          article: data,
        });
      }

      if (action === 'reject') {
        // Update news_articles to archived status (keep in database for audit)
        const { error: updateError } = await supabase
          .from('news_articles')
          .update({
            status: 'archived',
            published: false,
            updated_at: new Date().toISOString(),
          })
          .eq('id', itemId);

        if (updateError) {
          console.error('Reject error:', updateError);
          return res.status(500).json({
            success: false,
            error: updateError.message,
          });
        }

        return res.status(200).json({
          success: true,
          message: 'Article rejected and archived',
        });
      }

      if (action === 'delete') {
        // Permanently delete article from database
        const { error: deleteError } = await supabase
          .from('news_articles')
          .delete()
          .eq('id', itemId);

        if (deleteError) {
          console.error('Delete error:', deleteError);
          return res.status(500).json({
            success: false,
            error: deleteError.message,
          });
        }

        return res.status(200).json({
          success: true,
          message: 'Article permanently deleted',
        });
      }

      return res.status(400).json({
        success: false,
        error: 'Invalid action',
      });
    } catch (error: any) {
      console.error('Moderation error:', error);
      return res.status(500).json({
        success: false,
        error: error.message || 'Internal server error',
      });
    }
  }

  return res.status(405).json({
    success: false,
    error: 'Method not allowed',
  });
}
