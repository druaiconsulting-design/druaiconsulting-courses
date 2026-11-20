import type { VercelRequest, VercelResponse } from '@vercel/node'
import { createClient } from '@supabase/supabase-js'

// Gives a learner a short-lived link (10 minutes) to a lesson's slide deck PDF.
//
// The decks live in a private storage folder (course-decks). A member gets a link only when the
// lesson is live (Show, not Hide) and the member has an active enrollment in the lesson's course
// (course_enrollments.payment_status = 'active', the same test the lesson page and bunny-token run).
// The admin login skips the live and enrollment checks.
// The member's own login rides along on every read, so the database's row rules and the storage
// folder's read rule decide as well.

const BUCKET = 'course-decks'

export default async function handler(req: VercelRequest, res: VercelResponse) {
  res.setHeader('Cache-Control', 'no-store')

  if (req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' })
  }

  const rawLessonId = req.query.lessonId
  const lessonId = typeof rawLessonId === 'string' ? rawLessonId : ''
  if (!lessonId) {
    return res.status(400).json({ error: 'lessonId required' })
  }

  const authHeader = req.headers.authorization
  if (!authHeader?.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' })
  }
  const accessToken = authHeader.slice(7)

  try {
    const supabaseUrl  = process.env.VITE_SUPABASE_URL
    const supabaseAnon = process.env.VITE_SUPABASE_ANON_KEY
    if (!supabaseUrl || !supabaseAnon) {
      return res.status(500).json({ error: 'Server configuration error' })
    }

    const supabase = createClient(supabaseUrl, supabaseAnon, {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
    })

    const { data: { user }, error: authError } = await supabase.auth.getUser(accessToken)
    if (authError || !user) {
      return res.status(401).json({ error: 'Unauthorized' })
    }

    const adminEmail = (process.env.VITE_ADMIN_EMAIL || 'deanna@druaiconsulting.com').toLowerCase()
    const isAdmin = (user.email || '').toLowerCase() === adminEmail

    const { data: lesson, error: lessonError } = await supabase
      .from('course_lessons')
      .select('id, module_id, is_active, resources')
      .eq('id', lessonId)
      .maybeSingle()

    if (lessonError) {
      console.error('[course-deck-link] lesson lookup error:', lessonError)
      return res.status(500).json({ error: 'Internal server error' })
    }
    if (!lesson) {
      return res.status(403).json({ error: 'Forbidden' })
    }

    const resources: any[] = Array.isArray(lesson.resources) ? lesson.resources : []
    const deck = resources.find(r => r?.kind === 'deck' && typeof r?.path === 'string' && r.path)
    if (!deck) {
      return res.status(404).json({ error: 'No deck for this lesson' })
    }

    if (!isAdmin) {
      if (!lesson.is_active) {
        return res.status(403).json({ error: 'Forbidden' })
      }

      const { data: mod, error: moduleError } = await supabase
        .from('course_modules')
        .select('course_id')
        .eq('id', lesson.module_id)
        .maybeSingle()
      if (moduleError) {
        console.error('[course-deck-link] module lookup error:', moduleError)
        return res.status(500).json({ error: 'Internal server error' })
      }
      if (!mod?.course_id) {
        return res.status(403).json({ error: 'Forbidden' })
      }

      const { data: enrollments, error: enrollmentError } = await supabase
        .from('course_enrollments')
        .select('id')
        .eq('user_id', user.id)
        .eq('payment_status', 'active')
        .eq('course_id', mod.course_id)
        .limit(1)
      if (enrollmentError) {
        console.error('[course-deck-link] enrollment lookup error:', enrollmentError)
        return res.status(500).json({ error: 'Internal server error' })
      }
      if (!enrollments || enrollments.length === 0) {
        return res.status(403).json({ error: 'Forbidden' })
      }
    }

    const fileName = `${String(deck.title || 'Slides').replace(/[^\w .·—-]+/g, '').trim() || 'Slides'}.pdf`
    const { data: signed, error: signError } = await supabase.storage
      .from(BUCKET)
      .createSignedUrl(deck.path, 600, { download: fileName })
    if (signError || !signed?.signedUrl) {
      console.error('[course-deck-link] sign error:', signError)
      return res.status(403).json({ error: 'Forbidden' })
    }

    return res.status(200).json({ url: signed.signedUrl, expires: Math.floor(Date.now() / 1000) + 600 })
  } catch (err) {
    console.error('[course-deck-link] error:', err)
    return res.status(500).json({ error: 'Internal server error' })
  }
}
