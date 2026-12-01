/**
 * Type definitions for the Flows runtime.
 *
 * These mirror the Supabase schema added in migration 010 (`flows`,
 * `flow_nodes`, `flow_runs`, `flow_run_events`) plus the discriminated
 * unions the engine uses to typecheck node configs.
 *
 * Schema invariants enforced here that the DB CHECK constraints don't:
 *   - Each node_type maps to one config shape — adding a new node_type
 *     requires adding the matching config interface AND extending
 *     `FlowNodeConfig` so the engine's exhaustiveness checks light up.
 *   - Edges live INSIDE the config (each button row / list row carries
 *     `next_node_key`). The DB schema doesn't model this — the
 *     validator (PR #3) catches missing or orphan edges at save time.
 *
 * `next_node_key` is the stable string id stored in `flow_nodes.node_key`,
 * not a UUID, so flows can be cloned / templated without rewriting
 * references in JSONB.
 */

// ============================================================
// Node configs (discriminated union by node_type)
// ============================================================

export interface StartNodeConfig {
  /** Stable node_key of the first real node to advance to. */
  next_node_key: string;
}

export interface SendMessageNodeConfig {
  /** Plain text sent to the customer; can interpolate {{vars.X}}. */
  text: string;
  /** Auto-advance target after the message lands at Meta. */
  next_node_key: string;
}

export interface SendButtonsNodeConfig {
  text: string;
  /** Optional header / footer lines around the buttons. */
  header_text?: string;
  footer_text?: string;
  /** 1-3 buttons; Meta cap enforced in meta-api validation. */
  buttons: Array<{
    /** Stable id sent back by Meta when this button is tapped. */
    reply_id: string;
    /** Visible label (≤ 20 chars per Meta). */
    title: string;
    /** node_key the runner advances to when this button is tapped. */
    next_node_key: string;
    /**
     * Before following this button, have the account's AI check the
     * list in this var for a product written twice ("1 libra de queso"
     * + "2 libras de queso") and ask ONE question about it; the answer
     * is applied to the list and this node is shown again. Checked once
     * per version of the list, so confirming again moves on.
     */
    check_duplicates_var?: string;
    /**
     * Typed words that count as tapping this option ("listo", "sí",
     * "consumidor final"…), compared ignoring case, accents and emoji.
     * The visible title always counts too.
     */
    aliases?: string[];
  }>;
  /**
   * Optional escape hatch for when the customer types a plain-text
   * reply instead of tapping a button — very common in practice
   * (customers keep listing items instead of tapping "add more").
   * Without this, free text at a send_buttons node just triggers the
   * fallback policy's reprompt/handoff, silently dropping whatever
   * they typed. When set, the text is captured into `var_key` (same
   * append semantics as collect_input) and the run advances to
   * `next_node_key` instead of reprompting.
   */
  text_fallback?: TextFallbackConfig;
}

export interface TextFallbackConfig {
  var_key: string;
  /** See CollectInputNodeConfig.cross_sell — same rationale. */
  cross_sell?: boolean;
  append?: boolean;
  /** See CollectInputNodeConfig.lowercase — same rationale. */
  lowercase?: boolean;
  /** See CollectInputNodeConfig.price_question_reply — same rationale. */
  price_question_reply?: string;
  /** See CollectInputNodeConfig.general_info_reply — same rationale. */
  general_info_reply?: string;
  /** See CollectInputNodeConfig.debounce_ms — same rationale. */
  debounce_ms?: number;
  /** See CollectInputNodeConfig.disambiguate_products — same rationale. */
  disambiguate_products?: boolean;
  /** See CollectInputNodeConfig.disambiguation_show_price. */
  disambiguation_show_price?: boolean;
  /** See CollectInputNodeConfig.ai_clarify. */
  ai_clarify?: boolean;
  /** See CollectInputNodeConfig.edit_list_var. */
  edit_list_var?: string;
  next_node_key: string;
}

export interface SendListNodeConfig {
  text: string;
  /** Label of the tap-to-expand button on the message bubble. */
  button_label: string;
  header_text?: string;
  footer_text?: string;
  /** 1-10 rows TOTAL across sections; cap enforced in meta-api. */
  sections: Array<{
    title?: string;
    rows: Array<{
      reply_id: string;
      title: string;
      description?: string;
      next_node_key: string;
      /**
       * Typed words that count as tapping this option ("listo", "sí",
       * "consumidor final"…), compared ignoring case, accents and emoji.
       * The visible title always counts too.
       */
      aliases?: string[];
    }>;
  }>;
  /**
   * Same as SendButtonsNodeConfig.text_fallback: a customer who types
   * instead of opening the list (e.g. writes their order straight at a
   * list-style main menu) is captured and routed, not reprompted.
   */
  text_fallback?: TextFallbackConfig;  /**
   * Send `text` as a plain WhatsApp message instead of an interactive
   * list — a classic numbered menu ("1. Pedir desde aquí…") the
   * customer answers by typing the number. `text` must list the
   * options in the same order as the rows; the rows still define where
   * each number leads.
   */
  send_as_text?: boolean;
  /**
   * A link-button message sent just before the list (e.g. the greeting
   * with a "🛒 Catálogo express" button above a numbered menu). `url`
   * may be a whole `{{vars.x}}` (pair it with `catalog_link: true` on
   * this node); without a usable https link only `text` goes out.
   */
  intro_cta?: {
    text: string;
    button_text: string;
    url: string;
    /** Optional image header (public https URL). */
    header_image_url?: string;
    /** Send it right after `text` (a separate, eye-catching message) instead of before. */
    after?: boolean;
    /** Not again within these hours when the customer only says hello (0 / unset: always). */
    every_hours?: number;
  };
}

/**
 * Sends a single image / video / document via WhatsApp, then
 * auto-advances. The media file is uploaded to the `flow-media`
 * Supabase Storage bucket by the builder; `media_url` is the public
 * URL Meta fetches at send time.
 *
 * Why one node with a `media_type` discriminator (rather than three
 * separate node types): Meta's send-side payload differs only in the
 * top-level key (`image` / `video` / `document`) and the
 * filename-on-document quirk. Modeling three node types would triple
 * the builder forms, engine cases, and add-menu entries for no
 * meaningful behavioural difference.
 */
export interface SendMediaNodeConfig {
  media_type: "image" | "video" | "document";
  /** Public URL Meta will fetch. Uploaded via the builder's file picker. */
  media_url: string;
  /** Optional caption shown under the media (Meta caps at 1024 chars). */
  caption?: string;
  /**
   * Filename shown in the recipient's chat. Documents only — Meta
   * ignores it for image/video. Defaults to the file's original name
   * at upload time; the user can edit it.
   */
  filename?: string;
  /** Auto-advance target after the send lands at Meta. */
  next_node_key: string;
}

/**
 * Sends an approved WhatsApp message TEMPLATE, then auto-advances.
 *
 * Unlike `send_message` (a free-form session message, which Meta only
 * delivers within 24h of the customer's last message to this number),
 * a template send works regardless of session state — required for
 * the FIRST message to a contact who bought on the website but has
 * never messaged the WhatsApp number (no open session yet), and for
 * any other business-initiated nudge (abandoned cart, review request,
 * birthday) sent hours or days after the customer last wrote in.
 *
 * `template_name`/`template_language` must match an APPROVED row in
 * `message_templates` (approval happens in Meta's WhatsApp Manager,
 * outside this app). `params` are positional body variables — Meta
 * substitutes them into the template's {{1}}, {{2}}, … in order; each
 * entry supports the same `{{vars.x}}` interpolation as send_message.
 */
export interface SendTemplateNodeConfig {
  template_name: string;
  /** Meta locale code the template was approved under, e.g. "es". */
  template_language: string;
  /** Positional body variables, in {{1}}, {{2}}, … order. */
  params?: string[];
  /** Auto-advance target after the send lands at Meta. */
  next_node_key: string;
}

/**
 * Sends Meta's single-button "Call-To-Action URL" interactive message
 * — the button opens `url` directly in the customer's browser in one
 * tap, unlike `send_buttons` (which only ever returns a reply_id to
 * us). Meta caps this message type at exactly one button, so a menu
 * of several direct links is modeled as several send_cta_url nodes in
 * a row, not one node with multiple buttons.
 *
 * Tapping the button never produces a webhook event — WhatsApp treats
 * it as the customer leaving the chat to view a URL, not as a reply —
 * so there's no branching here (contrast send_buttons/send_list):
 * always auto-advance to `next_node_key` right after the send lands.
 */
export interface SendCtaUrlNodeConfig {
  /** Body text shown above the button (≤ 1024 chars). */
  text: string;
  /** Optional plain-text header (≤ 60 chars). */
  header_text?: string;
  /**
   * Optional image header (public https URL), instead of header_text —
   * e.g. a payment QR shown together with the button in one message,
   * since a separately-sent image often arrives after later messages.
   */
  header_image_url?: string;
  /** Optional grey footer line (≤ 60 chars). */
  footer_text?: string;
  /** Visible button label (≤ 20 chars per Meta). */
  button_text: string;
  /** Must start with http:// or https:// — Meta rejects anything else
   *  (no tel:, no wa.me is fine since that's https). */
  url: string;
  /** Auto-advance target after the send lands at Meta. */
  next_node_key: string;
}

/**
 * Any node may set this: on entering it, the run gets a sequential
 * per-account order number in `{{vars.order_number}}` ("0015") if it
 * doesn't have one yet — shown to the customer and staff so both refer
 * to the same order. Place it on a node before the text that shows it.
 */
export interface OrderNumberConfig {
  assign_order_number?: boolean;
  /** Same for a home-service request: `{{vars.service_number}}` ("S-0003"). */
  assign_service_number?: boolean;
}

/**
 * Side effects any node may declare, run when the run enters it (after
 * assign_order_number, before the node's own action). Each is
 * best-effort: a failure is logged on the run, never stops it.
 */
export interface NodeSideEffectsConfig {
  /**
   * Act on the run's web order (`vars.order_id`) in WooCommerce — e.g.
   * `{ "status": "cancelled", "note": "Cancelado por el cliente por
   * WhatsApp" }`. `{{vars.*}}` in the note are interpolated. A no-op
   * until WOOCOMMERCE_URL / _KEY / _SECRET are set on the server.
   */
  woo?: { status?: string; note?: string };
  /**
   * Move the run's order card (`vars.__deal_id`) to the board column of
   * this kind: "paid" | "ready" | "delivered" | "cancelled" | … (see
   * lib/pipelines/order-stages.ts). No customer message is sent for it.
   */
  order_card_stage?: string;
  /** In-app notification to the whole team; `{{vars.*}}` interpolated. */
  notify_team?: string;
  /**
   * "Repeat my last order": copy the list var of this name (e.g.
   * "order_text", plus its `_numbered` twin) from the contact's latest
   * handed-off run of this same flow. Nothing is set when there is no
   * earlier order — follow with a `condition` on the var (present /
   * absent) to branch.
   */
  prefill_last_order?: string;
  /**
   * Answer "where is my order?": send the status reply for the
   * contact's latest card on the order board (texts in Settings → My
   * business). The same answer is given automatically when a customer
   * asks in their own words.
   */
  order_status_reply?: boolean;
  /** "Mis pedidos → Historial": the contact's last 3 orders. */
  order_history_reply?: boolean;
  /** "Que me llamen": urgent alert to the whole team + reply to the customer. */
  call_request?: boolean;
  /**
   * Sets `{{vars.catalog_link}}`: the customer's personal link to the
   * product picker (/pedir/<token>, valid 24 h), or "" when the CRM's
   * public address isn't set — a send_cta_url node then sends its text
   * without the button.
   */
  catalog_link?: boolean;
  /**
   * Save the customer's billing profile from this collect var (a form's
   * `<var>_nombre/_cedula/_correo`, or typed text; "consumidor final"
   * too) onto the contact — see flows/customer-profile.ts. Sets
   * `{{vars.profile_ok}}` ("si" or ""), and on a problem
   * `{{vars.profile_problem}}` (what to fix) and clears the var so the
   * customer can answer again; on success the greeting name and
   * `{{vars.billing_info}}` / `{{vars.billing_line}}`. "No acepto" sets
   * `{{vars.profile_refused}}` = "si" instead (nothing saved).
   */
  save_customer_profile?: string;
  /** With save_customer_profile: "consumidor final" isn't accepted — name, ID number and email are required. */
  profile_required?: boolean;
  /** With save_customer_profile: name and ID number are enough; an email is kept if given. */
  profile_email_optional?: boolean;
  /**
   * Any node of a service request: when the customer turns out to only
   * want to BUY something ("solo quiero comprar la herramienta", "solo
   * necesito el destornillador", or the service advisor says so), the
   * product goes on the order list (`list_var`, default "order_text") and
   * the run continues at `next` (e.g. the order branch's start).
   * `item_var` holds what the customer first described, used when the
   * phrase itself doesn't name the product.
   */
  purchase_redirect?: { next: string; item_var?: string; list_var?: string };
  /**
   * Sets `{{vars.order_total_line}}` from the list in this var: the
   * estimated total of the products picked from the catalog (they carry
   * their price), or "" when none has a price.
   */
  list_total?: string;
}

/** Keeping a handed-off customer company — see HandoffNodeConfig.follow_up. */
export interface HandoffFollowUpConfig {
  /** Minutes between checks (e.g. 10). */
  every_minutes: number;
  /** Most times the customer is asked, and the most staff reminders. */
  max: number;
  /** Asked with [✅ Sí] [⏳ Aún no] buttons, e.g. "¿Ya le respondió nuestro asesor?". Empty = staff reminders only, nothing to the customer. */
  question: string;
}

export interface HandoffNodeConfig {
  /** Optional internal note written to flow_run_events.payload.note. */
  note?: string;
  /**
   * Tag put on the contact, e.g. "servicio-{{vars.svc_tipo_choice}}"
   * (folded to "servicio-gasfiteria"); skipped when a var is empty.
   */
  tag?: string;
  /**
   * Optional agent user_id to assign on the conversation when this
   * node fires. Leave unset to flip the status without assignment.
   */
  assign_to?: string;
  /**
   * Optional extra teammates to alert alongside `assign_to` — the
   * conversation still has exactly one owner (`assign_to`, mirrored
   * onto `conversations.assigned_agent_id`), but a sale shouldn't hinge
   * on one person seeing one notification. Each id here gets its own
   * in-app "conversation_assigned" notification row, same as the
   * owner's (deduplicated against `assign_to` by the runner).
   */
  notify_user_ids?: string[];
  /**
   * During opening hours, every `every_minutes` ask the customer whether
   * a person has answered yet ([✅ Sí] [⏳ Aún no]) and re-alert staff,
   * at most `max` times each. "Sí" — or staff replying from the inbox,
   * or the conversation being closed — stops it; "Aún no" re-alerts
   * staff right away. In-memory timers: a restart drops pending checks.
   */
  follow_up?: HandoffFollowUpConfig;
  /**
   * Put the order on the "Pedidos" board (see lib/pipelines): a card in
   * the first column titled with the order number and customer, the
   * handoff note as its notes. If the run already has a card (a web
   * order's, made when the order arrived) its notes are refreshed.
   */
  create_order_card?: boolean;
  /** Which board that card goes on: the order board (default) or the service board. */
  card_board?: "orders" | "services";
  /**
   * Sent (at most every 30 min, for 12h) when the customer writes again
   * after the handoff and no one from staff has replied in the inbox —
   * instead of silence. `{{vars.*}}` are interpolated.
   */
  after_handoff_reply?: string;
}

/**
 * Captures the customer's next free-text reply into
 * `flow_runs.vars[var_key]`, then advances.
 *
 * v1.5 ships without runtime validation (`validation` is accepted on
 * the config for forward compat but ignored by the runner); the
 * builder still surfaces the field so users can author flows that
 * v2 will start enforcing.
 */
export interface CollectInputNodeConfig {
  /**
   * A service advisor (see flows/service-guide.ts): once the customer has
   * described the job, the AI asks up to `max_questions` short questions
   * — one at a time — and writes `{{vars.<var_key>_resumen}}` (the job,
   * for staff) and `{{vars.<var_key>_qa}}` (the questions and answers).
   * If the var is already filled when the run reaches this node (e.g. the
   * first message described the job), the questions start right away.
   * `context` is interpolated, e.g. "Servicio: {{vars.svc_tipo_choice}}".
   */
  ai_guide?: {
    max_questions?: number;
    context?: string;
    /** What the advisor asks about: a job at home (default) or a bakery order. */
    kind?: "home_service" | "bakery";
  };
  /** Prompt text sent to the customer before they reply. */
  prompt_text: string;
  /**
   * Key under which to store the captured text in
   * `flow_runs.vars`. Stable identifier — used by downstream
   * `condition` nodes and `handoff` notes via interpolation.
   */
  var_key: string;
  /**
   * What kind of reply this node captures. Defaults to `"text"`.
   * `"image"` is for cases like a bank-transfer receipt — a plain
   * text reply at that point does NOT satisfy the node (falls to the
   * fallback policy's reprompt instead), and `var_key` receives the
   * image's `media_url` rather than typed text.
   */
  accept?: "text" | "image";
  /**
   * Only meaningful when `accept: "image"`. Live-testing showed a
   * blocking wait for a transfer receipt stalls the conversation —
   * the customer often hasn't gone and made the actual bank transfer
   * yet, so they have nothing to send. When true, a text reply is
   * accepted too (captured as-is into `var_key`, e.g. "ya transferí,
   * la foto te la mando en un momento") and the run advances instead
   * of reprompting for the photo.
   */
  optional?: boolean;
  /**
   * Reserved for v2. Accepted on the config but ignored by the v1.5
   * runner — captures any non-empty text.
   */
  validation?: "any" | "email" | "phone" | "regex";
  /** Used only when `validation === 'regex'`. */
  regex?: string;
  /**
   * When true, a new capture is appended (newline-joined) to any
   * existing value at `var_key` instead of overwriting it — lets a
   * flow loop back to the same collect_input node to build up a
   * multi-line answer across several customer messages (e.g. "add
   * another item?" looping back to re-collect), rather than each pass
   * discarding what came before. Defaults to false (overwrite), the
   * v1 behavior every existing flow already relies on.
   */
  append?: boolean;
  /**
   * When true, the captured text is lowercased before storing — for a
   * value a downstream `condition` node will substring-match (e.g.
   * "did they say transferencia?"), since customers freely mix case
   * (including ALL CAPS) and `contains` is case-sensitive. Leave unset
   * for values meant to be read as-is by a human (e.g. a free-text
   * order list), where preserving the customer's own casing is more
   * natural. Applied before `append`, so an appended multi-line value
   * is lowercased consistently rather than only on later turns.
   */
  lowercase?: boolean;
  /**
   * When true, the captured text is checked against the curated
   * cross-sell rules (see `lib/ai/cross-sell.ts`) and, on a match, the
   * business-authored aside is stashed into
   * `vars.<var_key>_cross_sell` (empty string when nothing matched or
   * one was already shown this run) for the node's own confirmation
   * text to interpolate. Checked against the ORIGINAL captured text
   * (before `lowercase`), fires at most once per run.
   */
  cross_sell?: boolean;
  /**
   * When set, an incoming reply that looks like a price/total question
   * (see `lib/flows/price-question.ts` — "cuánto es", "cuánto le
   * debo", etc.) is answered with this text INSTEAD of being captured
   * into `var_key` — checked before capture, so the question never
   * lands in the running order as if it were another item. The
   * customer stays on the same node afterward (no advance), free to
   * keep adding items or answer normally.
   */
  price_question_reply?: string;
  /** Asked again with this (shorter) text when the reply isn't valid; unset: prompt_text again. */
  reprompt_text?: string;
  /**
   * When set, an incoming reply that looks like a general "about the
   * business" question (see `lib/flows/general-question.ts` —
   * schedule, location, general range of products) is answered with
   * this text INSTEAD of being captured into `var_key` — checked
   * before capture, same rationale as `price_question_reply`. The
   * customer stays on the same node afterward (no advance).
   */
  general_info_reply?: string;
  /**
   * Delay (ms) before the node's confirmation/next message actually
   * sends — resets on every new capture, so a customer typing several
   * items back-to-back only gets ONE reply once they pause, instead of
   * a stacked "Anotado ✅ ¿algo más?" bubble after each item. The
   * capture itself is immediate and never lost; only the outbound
   * message + advance to `next_node_key` is deferred. Unset/0 keeps
   * the old immediate-reply behavior.
   */
  debounce_ms?: number;
  /**
   * When true, the captured text is checked against the account's
   * product catalog (`lib/ai/catalog.ts`) before storing. 2+ matches
   * (e.g. "coca cola" matching several sizes) pause the run on this
   * same node and send an interactive list of the candidates (name +
   * price per row, `lib/flows/meta-send.ts`'s `engineSendInteractiveList`)
   * instead of capturing the ambiguous text — the customer's tap
   * becomes the captured value (see `vars.__pending_disambiguation`
   * in the engine). 0 or 1 matches, or no catalog configured for the
   * account, fall through to today's plain-text capture. Defaults to
   * false — existing flows are unaffected unless authored to opt in.
   */
  disambiguate_products?: boolean;
  /**
   * Show each candidate's price in the disambiguation list (default
   * true). The store may choose to never quote prices in chat — the
   * catalog is only used to pin down WHICH product was meant, and a
   * human quotes it — in which case the row shows the full product
   * name instead.
   */
  disambiguation_show_price?: boolean;
  /**
   * Before confirming a batch of captured order lines, let the account's
   * AI tidy each line and — if one is too vague for a clerk to pick the
   * right product ("1 coca cola grande") — ask the customer ONE short
   * question, then fold the answer back in. Never quotes prices. Any AI
   * failure keeps the lines exactly as typed. See flows/order-clarify.ts.
   */
  ai_clarify?: boolean;
  /**
   * Don't send `prompt_text` on entering the node — the question was
   * already asked elsewhere (typically inside a WhatsApp template, the
   * only thing that can reach a customer outside the 24h window). The
   * node just waits for the reply; `prompt_text` is still used when
   * re-asking after an invalid reply (by then the customer has written,
   * so a normal message can reach them). No idle nudge either.
   */
  silent?: boolean;
  /**
   * Ask with an in-chat form (a PUBLISHED WhatsApp Flow) instead of a
   * plain question: `prompt_text` is sent with a `cta` button that opens
   * the form's `screen`. The submitted answers are captured into
   * `var_key` as "Label: value" lines (labels from `labels`, else the
   * field name) and each field into `{{vars.<var_key>_<field>}}`. A
   * typed reply is still accepted as plain text.
   */
  form?: { flow_id: string; cta: string; screen: string; labels?: Record<string, string> };
  /**
   * On a `silent` node waiting for a customer to write first (e.g. after
   * a web order): a message from ANY contact of the account whose text
   * matches this regex, with capture group 1 equal to
   * `vars[claim_var]`, claims the run — it moves to that contact and
   * conversation and continues. Covers a buyer who writes from a
   * different phone than the one on the order ("Pedido N°: 45635").
   */
  claim_pattern?: string;
  claim_var?: string;
  /**
   * Treat the reply as a CORRECTION to the list stored in this var
   * (newline-joined, e.g. "order_text") instead of capturing it: the
   * account's AI applies free text ("quita el 3 y los panes que sean
   * 12") and the run moves on to next_node_key (typically back to the
   * "confirm your list" step, so the customer sees the result). A bare
   * line number starts a by-number edit ("¿cómo debe quedar el 3?");
   * if the AI can't apply the text, the customer is asked for a line
   * number instead. `var_key` is unused in this mode.
   */
  edit_list_var?: string;
  /** Node to advance to after capture. */
  next_node_key: string;
}

export type ConditionOperator =
  | "equals"
  | "contains"
  | "present"
  | "absent";

export type ConditionSubject = "var" | "tag" | "contact_field";

/**
 * Routes the run based on a predicate over the contact's tags,
 * profile fields, or stored vars. Always auto-advances — no Meta
 * call, no customer-side input.
 */
export interface ConditionNodeConfig {
  subject: ConditionSubject;
  /**
   * For `var`: the key in flow_runs.vars.
   * For `tag`: the tag UUID (matched against contact_tags).
   * For `contact_field`: one of 'name' | 'email' | 'phone' | 'company'.
   */
  subject_key: string;
  operator: ConditionOperator;
  /** Compared against `subject` for `equals`/`contains`. Ignored for `present`/`absent`. */
  value?: string;
  /** Node to advance to when the predicate evaluates true. */
  true_next: string;
  /** Node to advance to when it evaluates false. */
  false_next: string;
}

export interface SetTagNodeConfig {
  mode: "add" | "remove";
  /** Tag UUID. The builder picks from the user's existing tags. */
  tag_id: string;
  next_node_key: string;
}

// Terminal nodes carry no config — they just stop the run.
export type EndNodeConfig = Record<string, never>;

/**
 * Total union — every concrete node_type the v1 engine understands.
 * Add new node types here and the engine's switch will flag missing
 * cases via TypeScript's exhaustiveness check.
 *
 * v1.5+ additions (collect_input, condition, set_tag, http_fetch) will
 * extend this union — out-of-scope for the v1 engine PR.
 */
export type FlowNodeConfig =
  | { node_type: "start"; config: StartNodeConfig }
  | { node_type: "send_message"; config: SendMessageNodeConfig }
  | { node_type: "send_buttons"; config: SendButtonsNodeConfig }
  | { node_type: "send_list"; config: SendListNodeConfig }
  | { node_type: "send_media"; config: SendMediaNodeConfig }
  | { node_type: "send_cta_url"; config: SendCtaUrlNodeConfig }
  | { node_type: "send_template"; config: SendTemplateNodeConfig }
  | { node_type: "collect_input"; config: CollectInputNodeConfig }
  | { node_type: "condition"; config: ConditionNodeConfig }
  | { node_type: "set_tag"; config: SetTagNodeConfig }
  | { node_type: "handoff"; config: HandoffNodeConfig }
  | { node_type: "end"; config: EndNodeConfig };

export type FlowNodeType = FlowNodeConfig["node_type"];

// ============================================================
// Triggers (matches `flows.trigger_type` + `trigger_config`)
// ============================================================

export interface KeywordTriggerConfig {
  /** One or more keywords. Match is case-insensitive by default. */
  keywords: string[];
  match_type?: "exact" | "contains";
  case_sensitive?: boolean;
}

// No knobs in v1 — the trigger has a single semantic. Kept as a type
// alias (not an empty interface) for forward compat without tripping
// the no-empty-object-type lint rule.
export type FirstInboundTriggerConfig = Record<string, never>;

export type FlowTriggerConfig =
  | { trigger_type: "keyword"; config: KeywordTriggerConfig }
  | { trigger_type: "first_inbound_message"; config: FirstInboundTriggerConfig }
  | { trigger_type: "manual"; config: Record<string, never> };

// ============================================================
// DB-row shapes (read by the engine via supabaseAdmin)
// ============================================================

export interface FlowRow {
  id: string;
  /** Account tenancy (NOT NULL post-017). The engine looks up active
   *  flows for inbound dispatch using this field. */
  account_id: string;
  /** Author. Used as a default sender-of-record on engine sends and
   *  preserved on flow_runs for log/audit display. */
  user_id: string;
  name: string;
  description: string | null;
  status: "draft" | "active" | "archived";
  trigger_type: "keyword" | "first_inbound_message" | "manual";
  trigger_config: KeywordTriggerConfig | FirstInboundTriggerConfig | Record<string, unknown>;
  entry_node_id: string | null;
  fallback_policy: FlowFallbackPolicy;
  execution_count: number;
  last_executed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface FlowNodeRow {
  id: string;
  flow_id: string;
  node_key: string;
  node_type: FlowNodeType;
  config: Record<string, unknown>;
  position_x: number;
  position_y: number;
  created_at: string;
}

export interface FlowRunRow {
  id: string;
  flow_id: string;
  /** Tenancy. Matches flows.account_id; NOT NULL post-017. */
  account_id: string;
  /** Audit. Matches the parent flow.user_id. */
  user_id: string;
  contact_id: string | null;
  conversation_id: string | null;
  status:
    | "active"
    | "completed"
    | "handed_off"
    | "timed_out"
    | "paused_by_agent"
    | "failed";
  current_node_key: string | null;
  last_prompt_message_id: string | null;
  vars: Record<string, unknown>;
  reprompt_count: number;
  started_at: string;
  last_advanced_at: string;
  ended_at: string | null;
  end_reason: string | null;
}

// ============================================================
// Fallback policy (matches flows.fallback_policy JSONB)
// ============================================================

export interface FlowFallbackPolicy {
  /** What to do when the customer reply doesn't match any option. */
  on_unknown_reply: "reprompt" | "handoff" | "ignore";
  /** Max reprompts before applying `on_exhaust`. */
  max_reprompts: number;
  /** Stale-run sweep cutoff. */
  on_timeout_hours: number;
  /** What to do once max_reprompts has been hit. */
  on_exhaust: "handoff" | "end";
  /**
   * Minutes of silence after a prompt before a one-time "¿sigues
   * ahí?" nudge — a customer who goes quiet mid-order otherwise hears
   * nothing again until the `on_timeout_hours` sweep, hours later.
   * Fires at most once per suspended node (cancelled the moment they
   * reply, whether that's before or after it fires) — never repeats
   * while they keep ignoring it, to avoid nagging. 0/unset disables it.
   */
  idle_nudge_minutes: number;
}

export const DEFAULT_FALLBACK_POLICY: FlowFallbackPolicy = {
  on_unknown_reply: "reprompt",
  max_reprompts: 2,
  on_timeout_hours: 24,
  on_exhaust: "handoff",
  idle_nudge_minutes: 0,
};

// ============================================================
// Engine input — what `dispatchInboundToFlows` accepts
// ============================================================

/**
 * Normalised view of an inbound message that the runner needs. The
 * webhook lifts this out of the raw Meta payload before invoking the
 * runner; keeps the runner free of any WhatsApp-API specifics.
 */
export type ParsedInbound =
  | {
      kind: "text";
      /** The user's typed message body. */
      text: string;
      /** Meta's `messages[0].id` — used for idempotency. */
      meta_message_id: string;
      /** Set when this text is a transcribed voice note. */
      voice?: boolean;
    }
  | {
      kind: "interactive_reply";
      /** The reply_id of the tapped button or list row. */
      reply_id: string;
      /** The visible title of the tapped option (for logging). */
      reply_title: string;
      meta_message_id: string;
    }
  | {
      kind: "image";
      /** Public URL of the already-downloaded/re-hosted image. */
      media_url: string;
      /** Optional caption the customer sent alongside the photo. */
      caption: string | null;
      meta_message_id: string;
    }
  | {
      /**
       * A cart the customer built in the WhatsApp catalog and sent
       * (Meta message type "order"). Every item carries the exact
       * catalog retailer id and the price Meta showed the customer, so
       * — unlike free text matched against the catalog — there is no
       * guessing about WHICH product they meant.
       */
      kind: "order";
      items: OrderItem[];
      /** One human-readable line per item, newline-joined — what gets
       *  captured into the order var, same shape as typed order lines. */
      text: string;
      meta_message_id: string;
    }
  | {
      /** A submitted in-chat form (WhatsApp Flow): field name → value. */
      kind: "form_reply";
      data: Record<string, string>;
      meta_message_id: string;
    }
  | {
      /**
       * Anything the runner can't read as text: audio (voice notes),
       * video, sticker, document. `media_url` is set when the media
       * could be verified with Meta (documents can still satisfy an
       * image-capture node — a transfer receipt often arrives as PDF).
       */
      kind: "other";
      message_type: string;
      media_url: string | null;
      /** The text sent with a video or document, when any. */
      caption?: string | null;
      meta_message_id: string;
    };

export interface OrderItem {
  retailer_id: string;
  /** Catalog name when the retailer id is known locally, else the id. */
  name: string;
  quantity: number;
  unit_price: number | null;
  currency: string | null;
}

export interface DispatchInboundInput {
  /** Account tenancy key. Drives the lookup of active flows and the
   *  idempotency check for previously-seen inbound message_ids. */
  accountId: string;
  /** Sender-of-record for the bot's outbound prompts on engine
   *  sends. Set by the webhook to the WhatsApp config owner. */
  userId: string;
  contactId: string;
  conversationId: string;
  message: ParsedInbound;
  /** The ad or post the customer came from (Meta's referral), if any. */
  referral?: { headline?: string; body?: string; source_type?: string } | null;
}

export interface DispatchInboundResult {
  /**
   * True iff the runner handled the message — it either advanced an
   * existing run or started a new one matching a flow trigger.
   * Webhook uses this to decide whether to also fire automations.
   */
  consumed: boolean;
  /** For diagnostics / logging — null when not consumed. */
  flow_run_id?: string;
  /** For diagnostics. */
  outcome?:
    | "advanced"
    | "started"
    | "completed"
    | "handed_off"
    | "fallback_fired"
    | "duplicate_inbound_ignored"
    | "no_match"
    | "debounced"
    | "awaiting_disambiguation"
    | "awaiting_clarification";
  /** A voice note's text, when it was transcribed (the AI reply can use it). */
  transcript?: string;
}

// ============================================================
// Helpers — exhaustiveness assertions
// ============================================================

/**
 * Throws a typed compile-time error if the switch over a discriminated
 * union forgets a case. Used in the engine's node-type switch.
 */
export function assertNever(x: never): never {
  throw new Error(`Unhandled node type: ${JSON.stringify(x)}`);
}
