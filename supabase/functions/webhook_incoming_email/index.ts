import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { validatePostmarkPayload, verifyPostmarkWebhookAuth } from '../_shared/auth.ts'

serve(async (req) => {
  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method Not Allowed' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 405,
    })
  }

  // Fail-closed Postmark-autentisering (SE-006)
  const authCheck = verifyPostmarkWebhookAuth(req.headers, Deno.env.get('POSTMARK_WEBHOOK_SECRET'))
  if (!authCheck.ok) {
    return new Response(JSON.stringify({ error: authCheck.error }), {
      headers: { 'Content-Type': 'application/json' },
      status: authCheck.status,
    })
  }

  let rawPayload: unknown
  try {
    rawPayload = await req.json()
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON body' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 400,
    })
  }

  const parsed = validatePostmarkPayload(rawPayload)
  if (!parsed.ok) {
    return new Response(JSON.stringify({ error: parsed.error }), {
      headers: { 'Content-Type': 'application/json' },
      status: parsed.status,
    })
  }

  const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
  const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? ''
  if (!supabaseUrl || !supabaseServiceKey) {
    return new Response(JSON.stringify({ error: 'Server configuration error' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 500,
    })
  }

  try {
    const supabaseClient = createClient(supabaseUrl, supabaseServiceKey)

    const { data: session, error: sessionError } = await supabaseClient
      .from('chat_sessions')
      .insert({
        ticket_type: 'email',
        customer_email: parsed.fromEmail,
        inbound_address: parsed.toEmail,
        email_subject: parsed.subject,
        status: 'waiting',
      })
      .select()
      .single()

    if (sessionError) throw sessionError

    const { error: msgError } = await supabaseClient
      .from('chat_messages')
      .insert({
        session_id: session.id,
        sender_type: 'visitor',
        message: parsed.body,
      })

    if (msgError) throw msgError

    return new Response(JSON.stringify({ success: true, session_id: session.id }), {
      headers: { 'Content-Type': 'application/json' },
      status: 200,
    })
  } catch (error) {
    console.error('Webhook error:', error)
    return new Response(JSON.stringify({ error: 'Internal server error' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 500,
    })
  }
})
