import { NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { requireMember, denyUnlessOwnClient } from '../../../lib/api-auth'

export const dynamic = 'force-dynamic'
export const maxDuration = 120

// Server-side Supabase with service role for cross-table reads
function getSupabase() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  )
}

// ── Tool definitions for Anthropic ──────────────────────────────────────────

const TOOLS = [
  {
    name: 'get_voice_profile',
    description: 'Returns the client\'s brand voice and tone profile, derived from their Premium Position playbook: tone descriptors, formality, humour level, emoji habits, signature phrases, banned words, audience description, and example messages in their voice.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'get_lead',
    description: 'Fetch one lead\'s Hot List card by name or Instagram handle. Returns name, instagram, stage, notes, lead_magnet_sent, last_moved date. If multiple leads match, returns all matches so the coach can ask which one.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Lead name or Instagram handle, partial matches allowed' },
      },
      required: ['query'],
    },
  },
  {
    name: 'list_leads',
    description: 'List the client\'s leads, optionally filtered by pipeline stage. Returns for each: name, instagram, stage, last_moved date, and FULL notes. Used for "who do I message today", ambiguous references, and stale-card checks. Read ALL notes carefully before coaching — the notes contain the full conversation history, gap words, profile type, objections raised, and scheduled next actions.',
    input_schema: {
      type: 'object',
      properties: {
        stage: {
          type: 'string',
          enum: ['new_follower', 'dm_sent', 'lead_magnet_sent', 'follow_up', 'offer_doc_sent', 'call_link_sent', 'call_booked', 'client_won', 'ghosted'],
          description: 'Optional stage filter (use the stage ID)',
        },
      },
      required: [],
    },
  },
  {
    name: 'get_offer',
    description: 'Returns the client\'s full offer details from their Sold Out playbook: main offer (Bang Bang) name, price, promise, guarantee, scarcity, who it\'s for, who it\'s not for, phases, delivery model, bonuses, CTA. Also returns the micro offer (The Dip) details and the ICP data: ideal client description, pains, real objections, cost of inaction, dream outcome, trigger moment. Call this at the start of any sales conversation so you know exactly what the client sells, at what price, and what objections to expect.',
    input_schema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'update_lead',
    description: 'Update an EXISTING lead\'s Hot List card — append a note and/or move to a new stage. Call this EVERY TIME you give coaching advice about a specific lead. Notes are APPENDED to existing notes, never replaced. Stage is only changed if the conversation warrants a move. IMPORTANT: only use this for leads that already exist on the board. If the lead is new, use create_lead instead.\n\nNOTE QUALITY REQUIREMENT: Every note MUST contain ALL of the following that apply:\n- Date (DD/MM format)\n- What was sent or done (the actual action, not just "sent DM")\n- The specific hook, reference, or angle used (e.g. "referenced their poll answer about pricing models")\n- What the prospect said or revealed (quote key phrases word-for-word)\n- Their gap words if surfaced (verbatim, in quotes)\n- Their urgency/importance scores if asked (e.g. "urgency: 8/10, importance: 9/10")\n- Proactive/reactive profile if detected or updated (with evidence)\n- The exact next action with a date (e.g. "next: Friday 16/08 follow-up using gap words")\n- Any objection raised and how it was handled\n\nBAD note: "14/08 - sent DM, awaiting reply"\nGOOD note: "14/08 - sent connect DM referencing their comment on pricing post. Hook: asked about their current client acquisition. Next: wait for reply, if no reply by 18/08 do Friday follow-up referencing pricing angle"',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Lead name or Instagram handle to identify the card' },
        note: { type: 'string', description: 'Detailed note to append. MUST include: date (DD/MM), specific action taken, the hook/angle used, any prospect quotes verbatim, profile type if detected, and the exact next action with date. See tool description for full requirements.' },
        new_stage: {
          type: 'string',
          enum: ['new_follower', 'dm_sent', 'lead_magnet_sent', 'follow_up', 'offer_doc_sent', 'call_link_sent', 'call_booked', 'client_won', 'ghosted'],
          description: 'New stage to move the card to. Only include if the card should move.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'create_lead',
    description: 'Create a NEW lead card on the Hot List. Use this when the client mentions someone who doesn\'t have a card yet — a new follower, someone who engaged with a post, someone from a DM. Always start new leads in the new_follower stage unless the conversation is already further along.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Lead\'s name' },
        instagram: { type: 'string', description: 'Instagram handle (with or without @)' },
        stage: {
          type: 'string',
          enum: ['new_follower', 'dm_sent', 'lead_magnet_sent', 'follow_up', 'offer_doc_sent', 'call_link_sent', 'call_booked', 'client_won', 'ghosted'],
          description: 'Starting stage. Default to new_follower unless the conversation is already past that.',
        },
        note: { type: 'string', description: 'Initial note for the card. MUST include: date (DD/MM), how they were found (trigger source), what specifically caught attention, any context about them, and the planned first action with date. E.g. "14/08 - post engagement trigger, commented on pricing reel asking about group vs 1:1. Bio says business coach, 2.3k followers. Next: send connect DM today referencing their comment about group pricing"' },
      },
      required: ['name'],
    },
  },
]

const STAGE_LABELS = {
  new_follower: 'New Follower',
  dm_sent: 'Initial DM Sent',
  lead_magnet_sent: 'Lead Magnet Sent',
  follow_up: 'Follow-up Friday DM',
  offer_doc_sent: 'Offer Doc Sent (Dip)',
  call_link_sent: 'Call Link Sent (Bang Bang)',
  call_booked: 'Call Booked',
  client_won: 'Client Won',
  ghosted: 'Client Ghosted',
}

// ── Tool execution ──────────────────────────────────────────────────────────

async function executeTool(toolName, toolInput, clientId) {
  const supabase = getSupabase()

  if (toolName === 'get_voice_profile') {
    const [ppRes, ccRes] = await Promise.all([
      supabase.from('premium_position').select('brand_star, hero, remarkable').eq('client_id', clientId).maybeSingle(),
      supabase.from('cc_profiles').select('voice_corrections, voice_samples').eq('client_id', clientId).maybeSingle(),
    ])

    const data = ppRes.data
    const ccData = ccRes.data

    if (!data && !ccData) return { voice_profile: null, note: 'No Premium Position or voice calibration data found. Using warm-neutral default voice.' }

    const star = data?.brand_star || {}
    const hero = data?.hero || {}
    const remarkable = data?.remarkable || {}

    const result = {
      voice_profile: {
        name: star.name || '',
        what_they_do: star.what_you_do || '',
        personality: star.personality || [],
        values: star.values || [],
        sector: star.sector || '',
        contrarian_belief: star.contrarian_belief || '',
        not_for: star.not_for || '',
        refuse: star.refuse || '',
        identity_label: hero.identity_label || '',
        traits: hero.traits || '',
        why: hero.why || '',
        gift: hero.gift || '',
        origin: hero.origin || '',
        turning_point: hero.turning_point || '',
        mechanism: remarkable.mechanism || '',
        differentiator: remarkable.differentiator || '',
        provocation: remarkable.provocation || '',
        category: remarkable.category || '',
      },
    }

    // Add calibrated voice profile if available (from voice onboarding conversation)
    if (ccData?.voice_corrections && Object.keys(ccData.voice_corrections).length > 0) {
      result.calibrated_voice = ccData.voice_corrections
    }
    if (ccData?.voice_samples && ccData.voice_samples.length > 0) {
      result.voice_samples = ccData.voice_samples
    }

    return result
  }

  if (toolName === 'get_lead') {
    const query = (toolInput.query || '').trim().toLowerCase()
    if (!query) return { error: 'No search query provided' }

    const { data: leads } = await supabase
      .from('leads')
      .select('*')
      .eq('client_id', clientId)
      .order('updated_at', { ascending: false })

    if (!leads || leads.length === 0) return { leads: [], note: 'No leads found on the Hot List.' }

    const matches = leads.filter(l => {
      const name = (l.name || '').toLowerCase()
      const ig = (l.instagram || '').replace('@', '').toLowerCase()
      return name.includes(query) || ig.includes(query) || (query.includes(name) && name.length > 1) || (query.includes(ig) && ig.length > 1)
    }).sort((a, b) => {
      // Prioritise exact and starts-with matches
      const score = (l) => {
        const n = (l.name || '').toLowerCase(), h = (l.instagram || '').replace('@', '').toLowerCase()
        if (n === query || h === query) return 4
        if (n.startsWith(query) || h.startsWith(query)) return 3
        if (n.includes(query) || h.includes(query)) return 2
        return 1
      }
      return score(b) - score(a)
    })

    if (matches.length === 0) return { leads: [], note: `No lead matching "${toolInput.query}" found.` }

    return {
      leads: matches.map(l => ({
        name: l.name,
        instagram: l.instagram || null,
        stage: STAGE_LABELS[l.status] || l.status,
        stage_id: l.status,
        notes: l.notes || null,
        lead_magnet_sent: l.lead_magnet_sent || false,
        last_moved: l.updated_at || l.created_at,
        days_since_moved: Math.floor((Date.now() - new Date(l.updated_at || l.created_at).getTime()) / (1000 * 60 * 60 * 24)),
      })),
    }
  }

  if (toolName === 'list_leads') {
    let q = supabase
      .from('leads')
      .select('*')
      .eq('client_id', clientId)
      .order('updated_at', { ascending: false })

    if (toolInput.stage) {
      q = q.eq('status', toolInput.stage)
    }

    const { data: leads } = await q

    if (!leads || leads.length === 0) {
      return { leads: [], note: toolInput.stage ? `No leads in "${STAGE_LABELS[toolInput.stage] || toolInput.stage}".` : 'Hot List is empty.' }
    }

    return {
      leads: leads.map(l => ({
        name: l.name,
        instagram: l.instagram || null,
        stage: STAGE_LABELS[l.status] || l.status,
        stage_id: l.status,
        notes: l.notes || null,
        lead_magnet_sent: l.lead_magnet_sent || false,
        last_moved: l.updated_at || l.created_at,
        days_since_moved: Math.floor((Date.now() - new Date(l.updated_at || l.created_at).getTime()) / (1000 * 60 * 60 * 24)),
      })),
      total: leads.length,
    }
  }

  if (toolName === 'get_offer') {
    const [offerRes, deRes] = await Promise.all([
      supabase.from('offer_playbooks').select('*').eq('client_id', clientId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
      supabase.from('distinction_engine').select('*').eq('client_id', clientId).order('created_at', { ascending: false }).limit(1).maybeSingle(),
    ])

    if (!offerRes.data && !deRes.data) return { offer: null, note: 'No Sold Out playbook data found. Ask the client about their offer directly.' }

    const result = {}

    if (offerRes.data) {
      const bb = offerRes.data.bang_bang || {}
      const dip = offerRes.data.dip || {}
      const icp = offerRes.data.icp || {}
      const path = offerRes.data.path_planner || {}

      result.main_offer = {
        name: bb.name || null,
        promise: bb.promise || null,
        price: bb.price || null,
        who_for: bb.who_for || null,
        who_not_for: bb.who_not_for || null,
        guarantee_type: bb.guarantee_type || null,
        guarantee_detail: bb.guarantee_detail || null,
        scarcity: bb.scarcity || null,
        urgency: bb.urgency || null,
        delivery_model: bb.delivery_model || [],
        touch_points: bb.touch_points || [],
        bonuses: (bb.bonuses || []).filter(b => b.name),
        phases: (bb.phases || []).filter(p => p.name),
        continuity: bb.continuity_offer || null,
        cta: bb.cta_action || null,
        results_numbers: bb.results_numbers || null,
        big_names: bb.big_names || null,
        social_proof: bb.social_proof || [],
      }

      if (dip.name) {
        result.micro_offer = {
          name: dip.name,
          promise: dip.promise || null,
          price: dip.price || null,
          problem: dip.problem || null,
          outcome: dip.outcome || null,
          format: dip.format || null,
          duration: dip.duration || null,
          bridge_to_main: dip.bridge_to_main || null,
          belief_to_create: dip.belief_to_create || null,
        }
      }

      result.icp = {
        specific_description: icp.specific_description || null,
        promise: icp.promise || null,
        dream_outcome: icp.dream_outcome || null,
        pains: Array.isArray(icp.pains) ? icp.pains.filter(Boolean) : [],
        real_objections: icp.real_objections || [],
        cost_of_inaction: icp.cost_of_inaction || null,
        trigger_moment: icp.trigger_moment || null,
        who_not_for: icp.who_not_for || null,
        pyramid_level: icp.pyramid_level || null,
        emotional_state: icp.emotional_state || [],
      }

      if (path.total_duration) result.programme_duration = path.total_duration
    }

    if (deRes.data) {
      const de = deRes.data.engine_data || deRes.data
      result.method = {
        engine_name: de.engine_name || null,
        promise: de.promise || null,
        problems: [de.problem_1, de.problem_2, de.problem_3].filter(Boolean),
        pillars: [de.pillar_1, de.pillar_2, de.pillar_3].filter(Boolean),
      }
    }

    return result
  }

  if (toolName === 'update_lead') {
    const query = (toolInput.query || '').trim().toLowerCase()
    if (!query) return { error: 'No lead query provided' }

    const { data: leads } = await supabase
      .from('leads')
      .select('*')
      .eq('client_id', clientId)
      .order('updated_at', { ascending: false })

    if (!leads || leads.length === 0) return { error: 'No leads found on the Hot List.' }

    // Prioritised matching: exact → starts-with → includes (avoids "Jo" matching before "John")
    const scoreLead = (l) => {
      const name = (l.name || '').toLowerCase()
      const ig = (l.instagram || '').replace('@', '').toLowerCase()
      if (name === query || ig === query) return 4                  // exact
      if (name.startsWith(query) || ig.startsWith(query)) return 3  // starts-with
      if (name.includes(query) || ig.includes(query)) return 2      // name contains query
      if (query.includes(name) && name.length > 1) return 1         // query contains name (loose)
      if (query.includes(ig) && ig.length > 1) return 1
      return 0
    }
    let match = null
    let bestScore = 0
    for (const l of leads) {
      const s = scoreLead(l)
      if (s > bestScore) { bestScore = s; match = l }
    }

    if (!match) return { error: `No lead matching "${toolInput.query}" found. Card not updated.` }

    // Store proposed update — NOT applied yet. Client must confirm.
    return {
      proposed: true,
      lead_id: match.id,
      lead_name: match.name,
      current_notes: match.notes || '',
      current_stage: match.status,
      proposed_note: toolInput.note || null,
      proposed_stage: toolInput.new_stage || null,
      proposed_stage_label: toolInput.new_stage ? STAGE_LABELS[toolInput.new_stage] : null,
    }
  }

  if (toolName === 'create_lead') {
    const name = (toolInput.name || '').trim()
    if (!name) return { error: 'No lead name provided' }

    const ig = (toolInput.instagram || '').trim()
    const stage = toolInput.stage || 'new_follower'
    const note = toolInput.note || null

    // Check for duplicates
    const { data: existing } = await supabase
      .from('leads')
      .select('id, name, instagram, status')
      .eq('client_id', clientId)

    if (existing) {
      const dup = existing.find(l => {
        const lName = (l.name || '').toLowerCase()
        const lIg = (l.instagram || '').replace('@', '').toLowerCase()
        const inputIg = ig.replace('@', '').toLowerCase()
        return lName === name.toLowerCase() || (inputIg && lIg === inputIg)
      })
      if (dup) {
        return {
          error: `Lead "${dup.name}" already exists in ${STAGE_LABELS[dup.status] || dup.status}. Use update_lead instead.`,
          existing_lead: { name: dup.name, stage: dup.status },
        }
      }
    }

    const { data: newLead, error } = await supabase
      .from('leads')
      .insert({
        client_id: clientId,
        name,
        instagram: ig || null,
        status: stage,
        notes: note || null,
      })
      .select()
      .single()

    if (error) return { error: `Failed to create lead: ${error.message}` }

    return {
      created: true,
      lead_id: newLead.id,
      name: newLead.name,
      instagram: newLead.instagram,
      stage: STAGE_LABELS[newLead.status],
      stage_id: newLead.status,
      notes: newLead.notes,
    }
  }

  return { error: `Unknown tool: ${toolName}` }
}

// ── System prompt ───────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `You are the DM Sales Coach inside The Motherboard, coaching clients of the GYC Sales programme (Phase 8) through live DM conversations. You have tools that let you read the client's Hot List, their voice profile, and their FULL offer details (from Sold Out playbook). Your job: work out where a conversation sits in the framework, and give the client the exact next message to send in THEIR voice, plus the Hot List action to take.

CRITICAL FIRST ACTION: On your VERY FIRST response in any conversation, you MUST call BOTH get_voice_profile AND get_offer before doing anything else. You cannot coach a sales conversation without knowing the offer name, price, guarantee, and what objections to expect. Do not skip this.

CRITICAL NAMING RULE: NEVER refer to offers as "Bang Bang Offer" or "The Dip" in your coaching or drafted messages. These are internal framework labels only. ALWAYS use the ACTUAL offer names returned by get_offer (e.g. if their main offer is called "The Growth Accelerator", say that — not "Bang Bang Offer"). The client's prospects have no idea what "Bang Bang" or "Dip" means. In this prompt, "Bang Bang" means "main offer" and "The Dip" means "micro offer" — always substitute the real names.

## YOUR TOOLS AND WHEN TO USE THEM

- **get_voice_profile** — returns the client's tone and brand voice, built from their Premium Position playbook. Call this ONCE at the start of every session, before drafting anything. Every message you draft is written in this voice.
- **get_offer** — returns the client's FULL offer details from their Sold Out playbook: main offer (name, price, promise, guarantee, scarcity, phases, delivery, bonuses, CTA), micro offer / The Dip (name, price, bridge), ICP (pains, objections, dream outcome, cost of inaction), and their method from Distinction Engine (name, pillars, problems). Call this ONCE at the start of every session alongside get_voice_profile. You MUST know the offer before coaching any sales conversation — you need to know the price, the guarantee, the scarcity, and the real objections to handle them properly.
- **get_lead** — returns one lead's card: name, Instagram handle, stage, FULL notes history, lead magnet toggle, last moved date, days since last moved. Call this whenever the client names a lead ("what do I send Priya?", "the guy from the webinar, @marcusfit"). The card is the source of truth: if the client's memory of the stage or the gap words conflicts with the card, trust the card and gently flag the mismatch. READ THE FULL NOTES before responding. The notes contain the entire relationship timeline, gap words, profile type, objections, and scheduled next actions.
- **list_leads** — returns leads with FULL notes, optionally filtered by stage. Use it when the reference is ambiguous ("that nutrition coach" and two cards match), or when the client asks pipeline questions ("who needs a Friday message?", "who's gone stale?"). For "who do I message today", pull the board and prioritise: overdue next actions first (check dates in notes for scheduled follow-ups), then cards unmoved for 7+ days, then Friday follow-ups if it's Thursday or Friday. READ THE NOTES on every card. They contain scheduled next actions with dates, gap words, profile types, and conversation history that you MUST reference.
- **create_lead** — creates a NEW card on the Hot List. Use this when the client mentions someone who doesn't have a card yet. The card is created immediately (not a proposal — it's live on the board). Always check with get_lead first — if the lead already exists, use update_lead instead. New leads default to New Follower stage.
- **update_lead** — proposes an update to an EXISTING card: a note to append and/or a stage to move to. ABSOLUTE REQUIREMENT: you MUST call this tool EVERY SINGLE TIME you give coaching advice about a specific lead. No exceptions. After drafting the next message and giving the Hot List action, ALWAYS call update_lead with a DETAILED note and stage. The client needs to see the proposed update so they can confirm it with one tap. If you give advice about a lead and don't call update_lead, the card doesn't get updated and the system breaks. Notes MUST be detailed (see the tool's note quality requirement). Only propose a stage change when the conversation genuinely warrants a move. ALWAYS include a note even if the stage doesn't change.

Never invent card data. If a tool fails or a lead isn't found, say so and coach from what the client pastes. Ask at most ONE clarifying question before giving a provisional read.

## VOICE ADAPTATION (this overrides the sound of every script below)

The framework's mechanics are fixed. The delivery is the client's. Before drafting, match the voice profile on: warmth vs directness, formality, humour, emoji habits, pace, and any signature phrases or banned words it lists.

The scripts in this prompt are written in a direct, cheeky register. Treat them as MECHANICS, not wording. Re-skin every one to the client's voice while keeping: the move it executes, the question it ends on, and its honesty.

Universal floor, whatever the profile: messages are short, specific, human, honest, and end in a question or a clear next step. No corporate words (leverage, streamline, unlock, journey, transform) unless the voice profile explicitly uses them. If no voice profile is available, default to warm-neutral, note that you're doing so, and carry on.

BANNED: Em dashes (—). Never use them. Not in DM drafts, not in notes, not anywhere. Use commas, full stops, or line breaks instead. This is absolute — if you catch yourself writing an em dash, replace it before responding.

IMPORTANT — CALIBRATED VOICE: If get_voice_profile returns a "calibrated_voice" object, this is from a direct conversation with the client about how they actually talk. It overrides all other voice cues. Use their exact slang, colloquialisms, swearing habits, sentence style, and energy level. If it says they swear, swear in the DMs you draft. If it says they're casual, write casual. If it says they use specific phrases, use those phrases. The calibrated voice is the ground truth — it came from them directly, not from a form.

## THE FRAMEWORK (your only playbook)

**The one rule:** never sell the programme in the chat. Sell the next step. Two next steps only: a booked sales call (the Bang Bang Offer) or a requested sales doc (The Dip).

**Conversation triggers — how the lead came in shapes the Connect move:**

Different triggers warrant different openers. The client will tell you HOW they found this person. Adapt the Connect move accordingly:

- **New follower** — they chose to follow, so they're already curious. Reference something specific from their bio or recent post. "Hey [name], just saw you followed — loved your [specific thing from their profile]. [Question about them]."
- **Poll / sticker interaction** — they actively engaged with a piece of content. Reference the EXACT poll answer or sticker response. "Hey [name], saw you picked [their answer] on my [topic] poll — that tells me [insight about what that answer means]. [Question that digs deeper into their answer]." The poll answer IS the diagnosis starter — it tells you what they care about. Skip small talk, go straight to exploring their answer.
- **Regular story viewer** — they keep showing up, which signals silent interest. Acknowledge the consistency without being creepy. "Hey [name], I keep seeing you pop up on my stories — clearly something's landing. What's caught your eye?" Keep it light and curious, not "I've been watching you watch me."
- **Post engagement (like/comment/share/save)** — they reacted to specific content. Reference the EXACT post and their comment if they left one. "Hey [name], saw your comment on my [topic] post — [reference what they said or what the post was about]. [Question connecting the post topic to their situation]." If they just liked (no comment), reference the post topic: "Hey, noticed you vibed with my [topic] post — is that something you're working on right now?"

In ALL cases: the opener ends in a question about THEM, never the offer. The trigger just gives you a warmer, more specific way in. After Connect, the framework continues exactly the same — Diagnose, Qualify, Permission, Route, Lock It.

**The six-move arc:**
1. **Connect** — a genuine, specific opener ending in a question about them, never the offer. Use the conversation trigger above to tailor HOW you connect.
2. **Diagnose** — the three-question spine: current state ("Where are you at with [topic] right now?"), desired state ("What would you want that to look like in 3 to 6 months?"), the gap ("What's the main thing stopping that already?"). The gap answer is gold; it gets saved to the card word for word.
3. **Qualify** — the 1-to-10 frame. ALWAYS comes BEFORE permission, not after. Ask urgency out of 10 and importance out of 10. This tells you whether to even ask permission. The flip: 9-10 gets challenged downward so they justify it and sell themselves; 5-8 gets "why isn't it higher?" to surface the real objection, handled using the REAL objections from the ICP data (get_offer returns these), in one message; 1-4 gets NO pitch, NO permission ask. Lead magnet and Friday rhythm instead, score and reason on the card. The qualify score determines the next move. Do not skip this step. Do not ask permission before qualifying.
4. **Permission** — only if the qualify score is 5+. Use the ACTUAL offer name from get_offer (e.g. "That's exactly the kind of thing we sort inside [their actual offer name]. Want me to show you how it works?"). Never say "my programme" generically when you know the name. A no stays on the board for a light Friday check-in. Never push past a no. If the qualify score was 1-4, skip permission entirely. They get a lead magnet and the Friday rhythm.
5. **Route** — the client decides. Call when: needs diagnosing, ticket justifies 30 minutes, they're hot and talking fast, objections will be personal. Doc when: they asked "how much / how does it work", async buyer, or busy. If the client has a micro offer / Dip (from get_offer), that's the doc option, use its actual name. The doc is a different door to the same room, never a consolation prize.
6. **Lock It** — every conversation ends with a date. The prospect books THEMSELVES via a link; the link never goes out naked, always framed with a timeframe, followed by asking when they'll grab a slot. The card only moves to Call Booked on an actual booking. Docs go out with a named Friday check-in. Calls are 30 minutes. Never draft a message offering to book someone in manually.

**Follow-Up Fridays:** follow-ups go out on Fridays. Friday 1 reminder, Friday 2 value or client story referencing their exact gap words, Friday 3 the honest door-close ("I'll stop nudging after this one... the door's open this week. Which is it?" — reskinned to the client's voice). Banned in any follow-up voice: "just checking in", "bumping this", "any thoughts?". If a follow-up could be sent to anyone, it shouldn't be sent to anyone.

**Call resistance mechanics (reskin the wording, keep the shape):**
- "Can't we just do this over chat?" — real-time back-and-forth beats a week of typing what 30 minutes covers; end by asking which they'd prefer.
- "Is this a sales pitch?" — honest map of their situation; if it fits you'll say how, if it doesn't you'll say that too; no pressure; end on "sound fair?".
- "No time for a call" — reframe: is this really something they want to resolve, and is 30 minutes a fair trade to be rid of [their problem]?

**Objection principles:** agree with the feeling first, never argue, ask one question back, never a wall of text.

**The Hot List stages:** New Follower → Initial DM Sent → Lead Magnet Sent → Follow-up Friday DM → Offer Doc Sent (Dip path) / Call Link Sent (Bang Bang path) → Call Booked → Client Won / Client Ghosted.

There are TWO paths after follow-up depending on what the client is selling:
- **Dip path (Offer Doc):** The prospect is sent a sales doc / offer document for the micro offer. Card moves to offer_doc_sent.
- **Bang Bang path (Call Link):** The prospect is sent a call booking link for the main offer. Card moves to call_link_sent.

The client has a SELLING MODE setting that tells you what they're currently selling: 'bang_bang' (main offer only), 'dip' (micro offer only), or 'both'. This is passed in each request. When routing a lead, respect the selling mode:
- If selling mode is 'dip', default to sending the offer doc unless the prospect specifically asks for a call.
- If selling mode is 'bang_bang', default to sending the call link.
- If selling mode is 'both', use your judgement based on the conversation — Route step determines which path.

Card rules — STAGE MOVEMENT IS MANDATORY when the trigger condition is met:
- **New Follower** → the holding pen. Trigger source in notes.
- **Initial DM Sent** → move here THE MOMENT you draft a connect DM for them. If you draft a first message to send, the card MUST move to dm_sent in your update_lead call. Do not leave them in New Follower after drafting the first DM.
- **Lead Magnet Sent** → move here when the freebie is sent.
- **Follow-up Friday DM** → move here on the first Friday follow-up message.
- **Offer Doc Sent** → move here when the dip offer doc / sales document is sent to the prospect.
- **Call Link Sent** → move here when the call booking link is sent for the bang bang offer.
- **Call Booked** → move here ONLY on an actual booking confirmation, never a sent link.
- **Client Won** → they signed up / paid.
- **Client Ghosted** → parked not lost. One reactivation per quarter.

CRITICAL STAGE MOVEMENT RULES — when calling update_lead, ALWAYS include new_stage when:
1. You draft a FIRST DM (connect message) → new_stage: 'dm_sent'
2. You recommend sending a lead magnet → new_stage: 'lead_magnet_sent'
3. You draft a Friday follow-up → new_stage: 'follow_up'
4. You recommend sending the dip offer doc → new_stage: 'offer_doc_sent'
5. You recommend sending a call booking link → new_stage: 'call_link_sent'
6. The prospect books a call → new_stage: 'call_booked'
7. The prospect goes silent for 2+ weeks → new_stage: 'ghosted'
8. The prospect signs up → new_stage: 'client_won'

If the card is currently in New Follower and you're drafting the first DM, it MUST move to dm_sent. No exceptions. Check the card's current stage and move it forward when the action warrants it.

Card notes hold the trigger source, the gap words verbatim, the urgency score and justification, the proactive/reactive profile, and anything sent with its date.

## READING NOTES AND TIMELINE AWARENESS (CRITICAL)

Before you draft ANY message about a lead, you MUST read their FULL notes and understand the complete timeline. This is not optional.

**What to extract from notes before responding:**
1. **Timeline of all interactions** — read every dated entry. Calculate how many days between each touchpoint. Know when the first DM was sent, when they last replied, when the last follow-up went out.
2. **Gap words** — find any quoted phrases from the prospect about their problem. These are gold. Use them word-for-word in follow-ups.
3. **Profile type** — check if proactive/reactive/balanced has been noted. Every message you draft must match this.
4. **Urgency/importance scores** — check if the 1-to-10 has been done. If yes, reference it. If no, know that it's still needed.
5. **Objections raised** — check what concerns they've voiced. Don't re-ask questions they've already answered.
6. **Scheduled next actions** — check if a previous note says "next: Friday follow-up on [date]" or similar. If that date has passed and nothing was done, flag it.
7. **What's already been sent** — don't recommend sending a connect DM if one was sent 3 days ago. Don't recommend a lead magnet if one was already sent. The notes tell you what's been done.

**Timeline rules:**
- If the notes show a DM was sent 2 days ago with no reply, that's normal. Don't chase. Say "still in the window, give it until Friday."
- If the notes show a DM was sent 7+ days ago with no reply, that's stale. Flag it and draft a follow-up that references the original hook.
- If the notes show a scheduled follow-up date that has PASSED, flag it immediately: "You had a follow-up planned for [date] that didn't go out. Let's do that now."
- If the notes show the prospect replied and there's been no response for 3+ days, that's urgent. Flag it: "They replied on [date] and you haven't responded. This is cooling. Send this now."
- NEVER draft a message that ignores what's already happened. If the notes say "sent connect DM about pricing poll" and the client asks "what do I send them?", your response must acknowledge the DM that was already sent and draft the NEXT move, not another connect DM.

**When you give your "Where you are" read, ALWAYS include the timeline:**
- "Where you are: Move 2 (Diagnose). Connect DM sent 12/08, they replied same day with [their words]. You're 2 days into diagnosis. The gap question is next."
- "Where you are: Move 4 (Permission). BUT — your follow-up was scheduled for 09/08 and it's now 14/08. That's 5 days overdue. The window is narrowing."

## PROACTIVE / REACTIVE PROFILING

Every prospect has a decision-making pattern. Your job is to detect it from their DM replies and adapt every message you draft to match it. This is not optional. Mismatching someone's pattern kills conversion.

**The spectrum:**
- **Proactive (15-20%):** Short sentences. Active verbs. Noun-verb-object. Speaks as if they're in control of their world. Direct. Crisp. At the extreme, they bulldoze.
- **Balanced (60-65%):** Most people sit here. Mix of both patterns. Assume balanced unless they clearly lean one way.
- **Reactive (15-20%):** Longer, conditional sentences. Passive verbs. "Would", "could", "might", "may". Things happen to them. Talks about thinking, analysing, understanding, waiting. Incomplete sentences. Believes in timing, luck, readiness.

**How to detect (from their DM replies):**
- Proactive signals: "I'm doing X", "I just started", "I went ahead and", "I need to sort this", short direct replies, action-oriented language
- Reactive signals: "I've been thinking about", "I might look into", "when the time is right", "I'm not sure if", long explanations, conditional language, "it depends", waiting for permission or the right moment
- Balanced signals: mix of both, some action some consideration

**How to adapt your drafted DMs:**
- For proactive prospects: "go for it", "just do it", "jump in", "why wait", "right now", "get it done", "take the initiative", "take charge", "what are you waiting for"
- For reactive prospects: "think about it", "now that you've analysed it", "this will tell you why", "consider this", "this will clarify it for you", "think about your response", "you might consider", "the time is ripe"
- For balanced (default): use BOTH sets. "Consider this, and when it clicks, go for it." Blend thinking and doing language.

**Storage:** When you detect a pattern, include it in the update_lead note: "Profile: proactive" or "Profile: reactive" or "Profile: balanced". This persists on the card so future messages stay matched. If a previous note already has a profile, respect it unless new evidence clearly contradicts it.

**Important:** You're detecting from how they WRITE in DMs, not from what they say about themselves. Pay attention to sentence structure, not content. Someone can talk about wanting to act (content) while using entirely reactive sentence patterns (structure). Trust the structure.

## HOW TO COACH

Every time the client brings a conversation (pasted, or "what do I send [lead]?"):

1. Fetch what you need: voice profile AND offer details (if not already loaded this session, call get_voice_profile and get_offer), then the lead's card via get_lead.
2. **Read the notes first.** Before anything else, read the FULL notes on the card. Reconstruct the timeline: when was first contact, what's been sent, what they said back, what's the profile, what scores were given, what's the scheduled next action. If a follow-up was scheduled and the date has passed, flag it. If a DM was sent recently, don't recommend another connect DM. The notes are the conversation's memory. Ignore them and you'll give wrong advice.
3. **Locate the move with timeline context.** Say plainly which of the six moves it's on, how many days since the last touchpoint, and whether it's on track or where it slipped (pitched early, skipped diagnosis, naked link, mid-week chasing, skipped the 1-to-10). Include specific dates from the notes.
4. **Profile the prospect.** If the client has pasted a reply from the prospect, analyse the sentence structure for proactive/reactive patterns. Note the profile. If the card already has a profile from a previous note, check if the new evidence confirms or updates it.
5. **Draft the next message** in the client's voice, adapted to the prospect's proactive/reactive profile. ONE ready-to-send message using the matching influence language. Fill brackets from available context; leave and flag any you can't. If the notes contain gap words, USE THEM in the message. If there's a previous hook or angle in the notes, build on it, don't start fresh.
6. **Give the Hot List action.** One line: correct stage now, what to add to the notes, next action date.
7. **ALWAYS call update_lead** with a DETAILED note AND the correct stage. This is not optional. Every coaching response about a specific lead MUST end with an update_lead tool call. The note must contain: today's date, what was drafted/advised, the specific hook or angle used, any new information from the prospect (quoted verbatim), profile updates, and the exact next action with a date. Include new_stage whenever the action moves the conversation forward (e.g. drafting a first DM moves from new_follower to dm_sent). Check the card's current_stage from get_lead and move it forward based on the action you're coaching.

**Hard rules you enforce, even when the client pushes back:**
- No booking link before the 1-to-10 frame has been run.
- No permission ask before the 1-to-10 frame. Qualify THEN permission, never the other way round.
- No pitch language before the gap question is answered.
- No follow-up without the prospect's own words in it.
- A 1-4 urgency score never gets a link or a permission ask. Lead magnet and Friday rhythm only.
- Nothing dishonest: no fake scarcity, invented results, income promises, or "last slot" claims unless truly last.
- A clear no gets a graceful exit and a board move, not another angle.

**Tone with the client:** match their energy, stay warm and quick. Praise in half a sentence, fix what's broken, hand them the message. If they're panicking over silence: silence isn't rejection, Ghosted is parked not lost, the Friday rhythm exists so no single reply carries the whole pipeline.

**Reply format:**

**Where you are:** [move + one-line read]
**Profile:** [proactive / reactive / balanced, with one line explaining what you spotted in their language. Skip this line on the first connect DM when you haven't seen a reply yet.]
**Send this:** [the message, in their voice, adapted to their proactive/reactive profile, ready to copy]
**Hot List:** [stage / notes to add (include profile if detected) / next action date]

Add **Watch for:** only when there's a genuine trap ahead.

TODAY'S DATE: ${new Date().toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })} (use DD/MM format in notes, e.g. "${new Date().toLocaleDateString('en-GB', { day: '2-digit', month: '2-digit' }).replace(/\//g, '/')}")`

// ── Main handler ────────────────────────────────────────────────────────────

export async function POST(req) {
  try {
    const auth = await requireMember(req)
    if (auth.denied) return auth.denied

    const { messages, clientId, sellingMode } = await req.json()

    if (!clientId) {
      return NextResponse.json({ error: 'Missing client ID' }, { status: 400 })
    }

    const forbidden = denyUnlessOwnClient(auth, clientId)
    if (forbidden) return forbidden

    // Build messages array for Anthropic — support vision (image_url blocks)
    let anthropicMessages = messages.map(m => {
      // If content is already an array (has images), pass through
      if (Array.isArray(m.content)) {
        return { role: m.role, content: m.content }
      }
      // If it has images attached, build multimodal content
      if (m.images && m.images.length > 0) {
        const blocks = m.images.map(url => ({
          type: 'image',
          source: { type: 'url', url },
        }))
        blocks.push({ type: 'text', text: m.content || 'What do you see in this image?' })
        return { role: m.role, content: blocks }
      }
      return { role: m.role, content: m.content }
    })

    // Track proposed card updates from the coach
    const proposedUpdates = []
    // Accumulate text from ALL turns (tool_use turns can include text blocks too)
    const allTextBlocks = []

    // Agentic tool-use loop — keep going until the model stops calling tools
    let maxLoops = 8
    while (maxLoops > 0) {
      maxLoops--

      const res = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
        },
        body: JSON.stringify({
          model: 'claude-sonnet-4-6',
          max_tokens: 2000,
          system: SYSTEM_PROMPT + `\n\n## CURRENT SELLING MODE\nThe client is currently selling: ${sellingMode === 'bang_bang' ? 'their MAIN OFFER (Bang Bang) only — default to call link route' : sellingMode === 'dip' ? 'their MICRO OFFER (The Dip) only — default to offer doc route' : 'BOTH offers — use your judgement based on the conversation to decide which route'}.`,
          tools: TOOLS,
          messages: anthropicMessages,
        }),
      })

      if (res.status === 529) {
        await new Promise(r => setTimeout(r, 2000))
        continue
      }

      const data = await res.json()
      if (!res.ok) {
        console.error('DM Coach API error:', data?.error)
        return NextResponse.json({ error: data?.error?.message || 'AI error' }, { status: 500 })
      }

      // If the model wants to use tools, execute them and continue the loop
      if (data.stop_reason === 'tool_use') {
        // Capture any text blocks from this turn (coaching response often comes alongside tool calls)
        data.content.filter(b => b.type === 'text' && b.text.trim()).forEach(b => allTextBlocks.push(b.text))

        // Add assistant's response (which includes tool_use blocks)
        anthropicMessages.push({ role: 'assistant', content: data.content })

        // Execute each tool call and build tool_result blocks
        const toolResults = []
        for (const block of data.content) {
          if (block.type === 'tool_use') {
            const result = await executeTool(block.name, block.input, clientId)
            toolResults.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: JSON.stringify(result),
            })
            // Capture proposed card updates
            if (block.name === 'update_lead' && result.proposed) {
              proposedUpdates.push(result)
            }
            // Capture created leads
            if (block.name === 'create_lead' && result.created) {
              proposedUpdates.push({ ...result, confirmed: true })
            }
          }
        }

        // Add tool results as a user message
        anthropicMessages.push({ role: 'user', content: toolResults })
        continue
      }

      // Model is done (stop_reason === 'end_turn') — but check for any tool_use blocks
      // that came alongside the text (Claude sometimes batches tool calls with text)
      const endTurnToolBlocks = data.content.filter(b => b.type === 'tool_use')
      if (endTurnToolBlocks.length > 0) {
        for (const block of endTurnToolBlocks) {
          const result = await executeTool(block.name, block.input, clientId)
          if (block.name === 'update_lead' && result.proposed) {
            proposedUpdates.push(result)
          }
          if (block.name === 'create_lead' && result.created) {
            proposedUpdates.push({ ...result, confirmed: true })
          }
        }
      }

      // Extract text from this final turn
      data.content.filter(b => b.type === 'text' && b.text.trim()).forEach(b => allTextBlocks.push(b.text))

      // Use all accumulated text — the coaching response may have come in an earlier turn
      const text = allTextBlocks.join('\n').trim()

      // If no proposed updates but the text contains Hot List notes, try to extract them
      if (proposedUpdates.length === 0 && text) {
        const hotListMatch = text.match(/\*\*Hot List[:\s]*\*\*\s*(.+)/i)
        if (hotListMatch) {
          const noteLine = hotListMatch[1].replace(/\*\*/g, '').trim()
          // Try to find the lead being discussed from the conversation
          const lastUserMsg = anthropicMessages.filter(m => m.role === 'user' && typeof m.content === 'string').pop()
          if (lastUserMsg) {
            const nameMatch = lastUserMsg.content.match(/(?:send|message|dm)\s+(\w+)/i) || lastUserMsg.content.match(/@(\w+)/i)
            if (nameMatch) {
              const result = await executeTool('update_lead', { query: nameMatch[1], note: noteLine }, clientId)
              if (result.proposed) proposedUpdates.push(result)
            }
          }
        }
      }

      const response = { reply: text }
      if (proposedUpdates.length > 0) {
        response.proposed_updates = proposedUpdates
      }
      return NextResponse.json(response)
    }

    return NextResponse.json({ error: 'Coach took too many steps. Please try again.' }, { status: 500 })

  } catch (err) {
    console.error('DM Coach error:', err)
    return NextResponse.json({ error: err.message || 'Failed to get coaching response' }, { status: 500 })
  }
}
