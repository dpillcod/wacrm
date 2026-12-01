import { supabaseAdmin } from './admin-client'
import { loadAiConfig } from './config'
import { buildConversationContext } from './context'
import { retrieveKnowledge } from './knowledge'
import { retrieveCatalogProducts, resolveCatalogProduct, resolveCatalogProducts } from './catalog'
import { addCartItem, getCartItems, formatCartSummary } from './cart'
import { generateReply } from './generate'
import { buildSystemPrompt } from './defaults'
import { buildHandoffSummary } from './handoff'
import { pickCrossSellSuggestion } from './cross-sell'
import { loadBusinessSettings } from '../business/settings'
import { campaignsForAi } from '../business/menu-promos'
import { localDate } from '../business/seasonal-replies'
import { logAiUsage } from './usage'
import { latestUserMessage } from './query'
import { botSaidRecently, engineSendText, engineSendProduct, engineSendProductList } from '@/lib/flows/meta-send'
import { alertPromisedPerson, keepWaitingText, loadOpenPromise, promisesPerson, withoutFiller, withoutPromise } from '@/lib/flows/person-promise'
import { isAckText } from '@/lib/flows/ack-words'
import { checkRateLimit, RATE_LIMITS } from '@/lib/rate-limit'
import { humanIsAttending } from '@/lib/flows/human-pause'

/**
 * Sent to the customer right before a handoff takes over. Without
 * this, the customer sees the bot go silent mid-conversation with no
 * acknowledgment at all — `text` is discarded on every handoff path
 * below, so whatever the model wrote (or was told to write via the
 * business-context prompt) never reaches them. Fixed Spanish copy:
 * this fork's canned strings are for one specific Spanish-speaking
 * account (see cross-sell.ts's suggestions), not a generic default.
 */
const HANDOFF_ACK_MESSAGE = 'Un momento, ya le aviso a un compañero para que le ayude 🙂'

/** How long to wait for a follow-up message before sending an answer. */
const NEWER_MESSAGE_WAIT_MS = 2_500

/** The customer's latest message in this conversation (its WhatsApp id). */
async function latestCustomerMessageId(
  db: ReturnType<typeof supabaseAdmin>,
  conversationId: string,
): Promise<string | null> {
  try {
    const { data } = await db
      .from('messages')
      .select('id')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
    return ((data as { id: string }[] | null) ?? [])[0]?.id ?? null
  } catch {
    return null // best-effort: without it, the reply just goes out
  }
}

/** What the customer last wrote ("" when it can't be read — best-effort). */
async function latestCustomerText(db: ReturnType<typeof supabaseAdmin>, conversationId: string): Promise<string> {
  try {
    const { data } = await db
      .from('messages')
      .select('content_text')
      .eq('conversation_id', conversationId)
      .eq('sender_type', 'customer')
      .order('created_at', { ascending: false })
      .limit(1)
    return ((data as { content_text: string | null }[] | null) ?? [])[0]?.content_text ?? ''
  } catch {
    return ''
  }
}

/** When a person was promised and hasn't written yet (best-effort). */
async function openPromise(db: ReturnType<typeof supabaseAdmin>, conversationId: string): Promise<number | null> {
  try {
    return await loadOpenPromise(db, conversationId)
  } catch {
    return null
  }
}

/**
 * Hand a conversation off to a human: pause the bot (sticky until
 * re-enabled), route to the configured handoff agent (null leaves it
 * in the shared queue), and leave a short internal note. Assigning
 * fires the `on_conversation_assigned` trigger, which notifies the
 * agent. Shared by both handoff triggers — the model asking for one,
 * and the reply cap being exhausted — so a customer never gets
 * silently ignored either way.
 */
async function handOffToHuman(
  db: ReturnType<typeof supabaseAdmin>,
  accountId: string,
  conversationId: string,
  contactId: string,
  userId: string,
  handoffAgentId: string | null,
  currentAssignedAgentId: string | null,
  summary: string,
): Promise<void> {
  try {
    await engineSendText({
      accountId,
      userId,
      conversationId,
      contactId,
      text: HANDOFF_ACK_MESSAGE,
      aiGenerated: true,
    })
  } catch (err) {
    // A send failure must never block the actual handoff below — the
    // conversation still needs to reach a human either way.
    console.error('[ai auto-reply] handoff ack send failed:', err)
  }

  // "Ya le aviso a un compañero" is a promise: tell the team
  // now, not only whoever opens the inbox.
  await alertPromisedPerson(db, { accountId, conversationId, contactId, said: summary }).catch((err) =>
    console.error('[ai auto-reply] team alert failed:', err),
  )

  const update: Record<string, unknown> = {
    ai_autoreply_disabled: true,
    ai_handoff_summary: summary,
  }
  if (handoffAgentId && !currentAssignedAgentId) {
    update.assigned_agent_id = handoffAgentId
  }
  await db.from('conversations').update(update).eq('id', conversationId)
}

interface DispatchArgs {
  /** Tenancy key — drives config, contact, and whatsapp_config lookups. */
  accountId: string
  conversationId: string
  contactId: string
  /** The account's WhatsApp config owner, used for the outbound send's
   *  audit columns (mirrors how the flow runner passes it through). */
  configOwnerUserId: string
}

/**
 * AI auto-reply for a freshly-arrived inbound message.
 *
 * Invoked from the WhatsApp webhook's `after()` block, only when no
 * deterministic flow consumed the message (flows win). Mirrors the flow
 * runner's contract: it owns its try/catch and NEVER throws — a failing
 * or slow LLM call must not affect the webhook's 200 to Meta.
 *
 * Eligibility gates (any → silent no-op):
 *   - AI off / auto-reply disabled for the account
 *   - a human agent is assigned (they own the thread)
 *   - auto-reply was disabled for this conversation (prior handoff)
 *   - the per-conversation reply cap is reached
 *   - there's nothing to reply to
 *
 * The 24h WhatsApp session window is inherently open here — we're
 * reacting to a customer message that just landed — so no separate
 * window check is needed.
 */
export async function dispatchInboundToAiReply(
  args: DispatchArgs,
): Promise<void> {
  const { accountId, conversationId, contactId, configOwnerUserId } = args
  console.log(`[ai auto-reply] dispatch invoked for conversation ${conversationId}`)

  try {
    const db = supabaseAdmin()

    const config = await loadAiConfig(db, accountId)
    if (!config || !config.autoReplyEnabled) {
      console.log('[ai auto-reply] skipped: not configured or disabled', {
        hasConfig: !!config,
        autoReplyEnabled: config?.autoReplyEnabled,
      })
      return
    }

    // Deterministic, user-configured responders win over the LLM — the
    // caller already excludes messages a Flow consumed. Message-level
    // automations (`new_message_received` / `keyword_match`) are
    // dispatched independently for this same inbound and may send their
    // own reply, so if the account has any active one we stand down to
    // avoid double-texting the customer. (Relationship triggers like
    // `first_inbound_message` don't count — they're not per-message
    // auto-responders.)
    const { data: autoResponders } = await db
      .from('automations')
      .select('id')
      .eq('account_id', accountId)
      .eq('is_active', true)
      .in('trigger_type', ['new_message_received', 'keyword_match'])
      .limit(1)
    if (autoResponders && autoResponders.length > 0) {
      console.log('[ai auto-reply] skipped: an active new_message_received/keyword_match automation exists')
      return
    }

    const { data: conv, error: convErr } = await db
      .from('conversations')
      .select('assigned_agent_id, ai_autoreply_disabled, ai_reply_count')
      .eq('id', conversationId)
      .maybeSingle()
    if (convErr || !conv) {
      console.log('[ai auto-reply] skipped: conversation lookup failed', convErr)
      return
    }
    if (conv.assigned_agent_id) {
      console.log('[ai auto-reply] skipped: conversation has a human assigned_agent_id')
      return // a human owns this thread
    }
    if (conv.ai_autoreply_disabled) {
      console.log('[ai auto-reply] skipped: ai_autoreply_disabled is true')
      return // handed off / turned off here
    }
    // A person from the team wrote here recently (without taking the
    // conversation): they're talking with the customer — the bot keeps
    // quiet instead of answering on top of them.
    // Same rule as the flows: only a reply to the customer counts, for
    // Mi negocio → humanPause.minutes (see flows/human-pause.ts).
    if (await humanIsAttending(db, accountId, conversationId)) {
      console.log('[ai auto-reply] skipped: a team member replied recently')
      return
    }
    // A person was already promised and hasn't written yet: "gracias" and
    // "ok" need no answer.
    const promisedAt = await openPromise(db, conversationId)
    const said = await latestCustomerText(db, conversationId)
    if (promisedAt !== null && isAckText(said)) {
      console.log('[ai auto-reply] skipped: an acknowledgement while a person is on the way')
      return
    }

    // Cheap early-out; the authoritative cap check is the atomic claim
    // below (this read can race a concurrent inbound). Reaching the cap
    // now hands off to a human instead of going silent — a customer who
    // keeps writing past the limit must not be left unanswered.
    if (conv.ai_reply_count >= config.autoReplyMaxPerConversation) {
      console.log('[ai auto-reply] reply cap reached — handing off to a human', conv.ai_reply_count)
      const capMessages = await buildConversationContext(db, conversationId)
      await handOffToHuman(
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        config.handoffAgentId,
        conv.assigned_agent_id,
        buildHandoffSummary({
          messages: capMessages,
          replyCount: conv.ai_reply_count ?? 0,
        }),
      )
      return
    }

    const answering = await latestCustomerMessageId(db, conversationId)
    const messages = await buildConversationContext(db, conversationId)
    if (messages.length === 0) {
      console.log('[ai auto-reply] skipped: buildConversationContext returned no messages')
      return
    }

    // Account-wide throttle on the shared BYO key. The per-conversation
    // cap bounds one thread; this bounds a burst across many threads (a
    // marketing blast landing 200 replies at once) so we never run the
    // owner's key past the provider's rate limit. Over the limit → skip
    // the auto-reply; the inbound still sits in the inbox for a human.
    const acctLimit = checkRateLimit(
      `ai-autoreply:${accountId}`,
      RATE_LIMITS.aiAutoReplyAccount,
    )
    if (!acctLimit.success) {
      console.warn(
        `[ai auto-reply] account ${accountId} hit the per-account rate limit — skipping this inbound.`,
      )
      return
    }

    // Ground the reply in the account's knowledge base (best-effort), and
    // fetch catalog candidates (opt-in — same "don't pay for work nobody
    // asked for" gate as the knowledge-base head-count check) in
    // parallel: neither depends on the other's result, and both are on
    // the hot path the customer is waiting on.
    const question = latestUserMessage(messages)
    const [knowledge, catalogCandidates] = await Promise.all([
      retrieveKnowledge(db, accountId, config, question),
      config.productSuggestionsEnabled
        ? retrieveCatalogProducts(db, accountId, question)
        : Promise.resolve([]),
    ])

    const systemPrompt = buildSystemPrompt({
      userPrompt: config.systemPrompt,
      mode: 'auto_reply',
      knowledge,
      catalogCandidates: catalogCandidates.map((p) => ({
        retailerId: p.retailerId,
        name: p.name,
        price: p.price,
        currency: p.currency,
      })),
    })

    // The business's own answers (delivery, payments, returns…) — the
    // official word, so the AI never makes up a policy.
    // Plus the campaigns running today (menu promotion, seasonal replies).
    const biz = await loadBusinessSettings(db, accountId)
    const customerInfo = biz.customerInfo.trim()
    const groundedPrompt = [
      systemPrompt,
      customerInfo
        ? `Información oficial del negocio para responder a los clientes (si algo no está aquí ni arriba, no lo inventes). Trata SIEMPRE al cliente de "usted" (nunca de "tú"). Formato de WhatsApp: negritas con UN solo asterisco (*así*), sin títulos ni ** dobles:\n${customerInfo}`
        : '',
      'Si el cliente escribe en inglés u otro idioma, responde en ese idioma.',
      'Estilo (manda sobre todo lo anterior): como una persona que atiende en el mostrador. Ve directo a lo que preguntó, en 1 frase corta (2 como máximo), sin "Perfecto", "Entiendo" ni repetir lo que el cliente dijo, y siempre de "usted". Como mucho UNA pregunta, solo si hace falta; nunca "¿necesita algo más?". No saludes si ya se saludó, no repitas algo que ya dijiste y no preguntes algo que el cliente ya respondió. Si no entiendes una palabra o no tienes el dato, di que un compañero le ayuda.',
      campaignsForAi(biz.menuPromos, biz.seasonalReplies, localDate(biz.utcOffsetHours)),
    ]
      .filter(Boolean)
      .join('\n\n')

    console.log('[ai auto-reply] calling provider', { provider: config.provider, model: config.model })
    const { text: generatedText, handoff, usage, recommendedRetailerIds, cartAdds, wantsCartTotal } = await generateReply({
      config,
      systemPrompt: groundedPrompt,
      messages,
    })
    let text = generatedText ? withoutFiller(generatedText) : generatedText
    console.log('[ai auto-reply] provider responded', { handoff, textLength: text?.length ?? 0 })

    // Record token spend on the account's BYO key. Fire-and-forget so it
    // never adds latency to the customer-facing send: `logAiUsage`
    // swallows its own errors, so the floating promise can't reject.
    // Logged regardless of handoff — the provider call happened either
    // way.
    void logAiUsage(db, {
      accountId,
      conversationId,
      mode: 'auto_reply',
      provider: config.provider,
      model: config.model,
      usage,
    })

    if (handoff || !text) {
      // The model can't (or shouldn't) answer — stop auto-replying on
      // this thread and hand it to a human.
      await handOffToHuman(
        db,
        accountId,
        conversationId,
        contactId,
        configOwnerUserId,
        config.handoffAgentId,
        conv.assigned_agent_id,
        buildHandoffSummary({ messages, replyCount: conv.ai_reply_count ?? 0 }),
      )
      return
    }

    // Curated cross-sell aside — only on a normal (non-handoff) reply,
    // never competing with a "your order is complete" or handoff
    // message. Deterministic keyword match, not the model's call — see
    // cross-sell.ts for why.
    const crossSell = pickCrossSellSuggestion(
      question ?? '',
      messages,
      (await loadBusinessSettings(db, accountId)).crossSell,
    )
    if (crossSell) {
      text = `${text}\n\n${crossSell}`
    }

    // "Como está" + "Me ayuda con una compra" a few seconds apart (Nov 12):
    // the newer message gets the answer, with this one in its context —
    // not two greetings in a row. A message lands in the inbox a second
    // or two after WhatsApp sends it, hence the short wait.
    if (answering) await new Promise((resolve) => setTimeout(resolve, NEWER_MESSAGE_WAIT_MS))
    if (answering && (await latestCustomerMessageId(db, conversationId)) !== answering) {
      console.log('[ai auto-reply] skipped: the customer wrote again; that message gets the reply')
      return
    }

    // The reply promises a person: the team is told every time (Nov 30:
    // "déjeme llamar a alguien del equipo", and nobody was). Already
    // promised and still waiting: never the same promise again — one
    // short line at most, and the alert goes out again.
    if (promisesPerson(text)) {
      await alertPromisedPerson(db, { accountId, conversationId, contactId, said })
      const rest = withoutPromise(text)
      if (promisedAt !== null && rest) {
        text = rest
      } else if (promisedAt !== null) {
        const waiting = keepWaitingText(promisedAt)
        if (!(await botSaidRecently(db, conversationId, waiting))) {
          await engineSendText({ accountId, userId: configOwnerUserId, conversationId, contactId, text: waiting })
        }
        return
      }
    }

    // Atomically claim a reply slot: the cap check + increment happen in
    // one UPDATE, so concurrent inbounds can never overshoot the cap. If
    // another inbound just took the last slot, `claimed` is false and we
    // skip the send. (We consume a slot slightly before the send lands —
    // fail-safe: under-reply rather than over-reply.)
    const { data: claimed, error: claimErr } = await db.rpc(
      'claim_ai_reply_slot',
      {
        conversation_id: conversationId,
        max_replies: config.autoReplyMaxPerConversation,
      },
    )
    if (claimErr) {
      // A real error here (vs. losing the cap race) is almost always a
      // deploy issue — e.g. `claim_ai_reply_slot` not EXECUTE-able by the
      // service role, or the migration not applied. Log it loudly: a
      // silent return makes "auto-reply never fires" undiagnosable.
      console.error('[ai auto-reply] claim_ai_reply_slot failed:', claimErr)
      return
    }
    if (claimed !== true) {
      console.log('[ai auto-reply] skipped: lost claim_ai_reply_slot race', { claimed })
      return
    }

    console.log('[ai auto-reply] sending text reply to Meta')
    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text,
      aiGenerated: true,
    })

    // Product card/list sends alongside the text reply, not instead of
    // it, and does NOT consume its own reply-cap slot — the cap already
    // ran above and only bounds how many times the bot answers, not
    // how many messages one answer produces. Wrapped in its own
    // try/catch so a Meta/catalog failure here can never undo or mask
    // the text reply that already landed.
    if (config.productSuggestionsEnabled && recommendedRetailerIds.length > 0) {
      try {
        const { data: waConfig } = await db
          .from('whatsapp_config')
          .select('catalog_id')
          .eq('account_id', accountId)
          .maybeSingle()

        if (waConfig?.catalog_id) {
          if (recommendedRetailerIds.length === 1) {
            const product = await resolveCatalogProduct(
              db,
              accountId,
              recommendedRetailerIds[0],
            )
            if (product) {
              await engineSendProduct({
                accountId,
                userId: configOwnerUserId,
                conversationId,
                contactId,
                catalogId: waConfig.catalog_id,
                productRetailerId: product.retailerId,
                aiGenerated: true,
              })
            }
          } else {
            const products = await resolveCatalogProducts(
              db,
              accountId,
              recommendedRetailerIds,
            )
            if (products.length > 0) {
              await engineSendProductList({
                accountId,
                userId: configOwnerUserId,
                conversationId,
                contactId,
                catalogId: waConfig.catalog_id,
                headerText: 'Opciones disponibles',
                bodyText: 'Elige la que te interese:',
                sections: [
                  { productRetailerIds: products.map((p) => p.retailerId) },
                ],
                aiGenerated: true,
              })
            }
          }
        }
      } catch (err) {
        console.error('[ai auto-reply] product card/list send failed:', err)
      }
    }

    // Cart bookkeeping — also alongside the text reply, also not
    // counted against the reply cap. Adds land first so a total
    // requested in the same message already reflects them.
    if (config.productSuggestionsEnabled && (cartAdds.length > 0 || wantsCartTotal)) {
      try {
        for (const add of cartAdds) {
          await addCartItem(db, accountId, conversationId, add.retailerId, add.quantity)
        }
        if (wantsCartTotal) {
          const items = await getCartItems(db, conversationId)
          await engineSendText({
            accountId,
            userId: configOwnerUserId,
            conversationId,
            contactId,
            text: formatCartSummary(items),
            aiGenerated: true,
          })
        }
      } catch (err) {
        console.error('[ai auto-reply] cart bookkeeping failed:', err)
      }
    }
  } catch (err) {
    console.error('[ai auto-reply] dispatch failed:', err)
  }
}
