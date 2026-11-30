// GameOrchestrator: the Durable Object that owns the tick loop, the admin
// API surface, and the WebSocket pub/sub for live display events.
//
// The DO holds itself open via DurableObjectState.storage.setAlarm — every
// alarm fire calls processTick, persists results to D1, and reschedules the
// next alarm TICK_INTERVAL_MS in the future.

import type { Env } from "./worker.js";
import { Db } from "./db.js";
import { Stellar } from "./stellar.js";
import { MppClient } from "./mpp-client.js";
import { processTick, type TickDeps } from "./tick.js";
import { createRandomEventsState, type RandomEventsState } from "./random-events.js";
import type { Agent, GameEvent, TickerEntry } from "./types.js";
import type { LlmDeps, GossipMoment } from "./llm.js";
import { generateGossip, makeOpenAI } from "./llm.js";
import { getPersona } from "./personas.js";
import { sendEmail, claimConfirmationEmail, progressSummaryEmail, finaleEmail } from "./email.js";

interface BroadcastMessage {
  type: "game_event" | "ticker_update";
  data: unknown;
}

// Coaching is structured as three quarter-long windows. The owner gets one
// directive credit per quarter and can spend it any time within the range.
// Q1 (ticks 1-11) is a warm-up — no coaching. After tick 12 (when the Q1
// Retreat mode: coaching is always open. Claimers may submit a directive
// at any tick; submissions persist until overwritten or cleared. No
// quarter gates, no credit limits.

const DIRECTIVE_MAX_LENGTH = 280;
const PASSWORD_MIN_LENGTH = 4;
const PASSWORD_MAX_LENGTH = 128;
const PBKDF2_ITERATIONS = 100_000;
// Coach names, emails and directive history are deleted this long after a
// game ends (privacy notice: "about an hour").
const POST_GAME_CLEANUP_MS = 60 * 60 * 1000;
// Backstop for games that never reach a normal end: a halted game nobody
// resumes, or a host who postpones the post-game cleanup. Coach data is
// deleted after this long regardless.
const ABANDONED_GAME_CLEANUP_MS = 24 * 60 * 60 * 1000;
const PBKDF2_SALT_BYTES = 16;
const PBKDF2_HASH_BYTES = 32;

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** PBKDF2-SHA256 password hash. Stored as JSON: {salt, hash, iterations}. */
async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(PBKDF2_SALT_BYTES));
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const hashBuf = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" },
    keyMaterial,
    PBKDF2_HASH_BYTES * 8
  );
  return JSON.stringify({
    salt: bytesToBase64(salt),
    hash: bytesToBase64(new Uint8Array(hashBuf)),
    iterations: PBKDF2_ITERATIONS,
  });
}

/** Verify a password against a stored PBKDF2 record. Constant-time compare. */
async function verifyPassword(password: string, storedRecord: string): Promise<boolean> {
  let parsed: { salt: string; hash: string; iterations: number };
  try {
    parsed = JSON.parse(storedRecord);
  } catch {
    return false;
  }
  const salt = base64ToBytes(parsed.salt);
  const expected = base64ToBytes(parsed.hash);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    { name: "PBKDF2" },
    false,
    ["deriveBits"]
  );
  const hashBuf = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: parsed.iterations, hash: "SHA-256" },
    keyMaterial,
    expected.length * 8
  );
  const actual = new Uint8Array(hashBuf);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

export class GameOrchestrator {
  private state: DurableObjectState;
  private env: Env;
  private sockets = new Set<WebSocket>();

  // In-memory random-events state. It's fine that this resets on DO eviction —
  // the only thing it tracks is "has the midgame initiative fired" and "what
  // tick was the last weekly", and those are both tick-deterministic enough
  // that a missed re-trigger is acceptable.
  private randomEventsState: RandomEventsState = createRandomEventsState();

  // Coalesce concurrent alarm fires (shouldn't happen, but cheap insurance).
  private tickInFlight = false;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // CORS preflight — admin/api/health are all browser-callable. Wildcard
    // origin is safe here: admin endpoints still require the Bearer token,
    // and CORS only protects against cookie-authenticated cross-site calls,
    // which we don't use.
    if (
      request.method === "OPTIONS" &&
      (url.pathname.startsWith("/api/") ||
        url.pathname.startsWith("/admin/") ||
        url.pathname === "/health")
    ) {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    // /health — public liveness probe
    if (url.pathname === "/health") {
      return withCors(
        Response.json({
          service: "orchestrator",
          status: "ok",
          connectedSockets: this.sockets.size,
        })
      );
    }

    // /ws — WebSocket upgrade for live event stream
    if (url.pathname === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket upgrade", { status: 426 });
      }
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      this.acceptSocket(server);
      return new Response(null, { status: 101, webSocket: client });
    }

    // /admin/* — Bearer-auth gated control surface (CORS-enabled for the
    // dashboard's pause button)
    if (url.pathname.startsWith("/admin/")) {
      const authError = this.checkAdminAuth(request);
      if (authError) return withCors(authError);
      return withCors(await this.handleAdmin(url, request));
    }

    // /api/* — public read-only state + claim flow, CORS-enabled
    if (url.pathname.startsWith("/api/")) {
      return withCors(await this.handleApi(url, request));
    }

    return new Response("not found", { status: 404 });
  }

  // ----- WebSocket fan-out --------------------------------------------------

  private acceptSocket(ws: WebSocket): void {
    ws.accept();
    this.sockets.add(ws);
    ws.addEventListener("close", () => this.sockets.delete(ws));
    ws.addEventListener("error", () => this.sockets.delete(ws));
  }

  private broadcast(message: BroadcastMessage): void {
    const data = JSON.stringify(message);
    for (const ws of this.sockets) {
      try {
        ws.send(data);
      } catch {
        this.sockets.delete(ws);
      }
    }
  }

  // ----- Auth ---------------------------------------------------------------

  private checkAdminAuth(request: Request): Response | null {
    const auth = request.headers.get("authorization") || "";
    if (!auth.startsWith("Bearer ")) {
      return Response.json({ error: "Missing authorization header" }, { status: 401 });
    }
    if (auth.slice(7) !== this.env.ADMIN_SECRET) {
      return Response.json({ error: "Invalid admin token" }, { status: 403 });
    }
    return null;
  }

  // ----- Admin endpoints ----------------------------------------------------

  private async handleAdmin(url: URL, request: Request): Promise<Response> {
    const db = new Db(this.env.DB);
    const path = url.pathname.replace(/^\/admin/, "");

    if (path === "/status" && request.method === "GET") {
      return Response.json({
        status: await db.getGameStatus(),
        tick: await db.getCurrentTick(),
        connectedSockets: this.sockets.size,
        timestamp: new Date().toISOString(),
      });
    }

    if (path === "/start" && request.method === "POST") {
      const current = await db.getGameStatus();
      if (current === "running") {
        return Response.json({ error: "Game already running" }, { status: 400 });
      }
      const { hrFunding } = await this.startGame(db);
      return Response.json({
        status: "running",
        startedAt: new Date().toISOString(),
        hrFunding,
      });
    }

    // Debug-only: send a single test email through the EMAIL binding so we
    // can verify Cloudflare Email Sending end-to-end without waiting for the
    // tick-15 progress batch. Admin-gated.
    if (path === "/test-email" && request.method === "POST") {
      let body: { to?: string };
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const to = body.to;
      if (!to) return Response.json({ error: "to is required" }, { status: 400 });
      if (!this.env.EMAIL) {
        return Response.json({ error: "email is switched off (no EMAIL binding)" }, { status: 503 });
      }
      try {
        await this.env.EMAIL.send({
          to,
          from: { email: "hr@megacorp.lol", name: "MegaCorp HR" },
          subject: "Quarterly Ascension — binding test",
          html: "<p>This was sent through the Worker's <code>send_email</code> binding. If you see it, end-to-end delivery works.</p>",
          text: "This was sent through the Worker's send_email binding. If you see it, end-to-end delivery works.",
        });
        return Response.json({ ok: true, to });
      } catch (err) {
        return Response.json({ error: String(err) }, { status: 500 });
      }
    }

    // Debug-only: make one tiny model call through the AI Gateway and report
    // what came back, so the gateway + token + billing setup can be checked
    // without starting a game. Admin-gated. Returns the gateway's error
    // status and message on failure; never returns headers or the token.
    // Optional body: { endpoint?: "compat" | "openai", model?: string } to
    // try the provider-native endpoint or another model name.
    if (path === "/test-llm" && request.method === "POST") {
      let body: { endpoint?: string; model?: string } = {};
      try {
        body = await request.json();
      } catch {
        // empty body is fine — use the defaults
      }
      const endpoint = body.endpoint === "openai" ? "openai" : "compat";
      const baseUrl =
        endpoint === "openai"
          ? this.env.OPENAI_BASE_URL.replace(/\/compat\/?$/, "/openai")
          : this.env.OPENAI_BASE_URL;
      const model = body.model ?? "openai/gpt-5.5";
      const openai = makeOpenAI({
        openaiBaseUrl: baseUrl,
        openaiApiKey: this.env.OPENAI_API_KEY,
        cfAigToken: undefined,
        unifiedBilling: this.env.AIG_UNIFIED_BILLING === "true",
      });
      // Describe the stored gateway token without revealing it: its shape
      // (catches a pasted URL, ID or "Bearer " prefix) and whether Cloudflare
      // itself accepts it as an API token for the gateway's account.
      const stored = this.env.CF_AIG_TOKEN ?? "";
      // If the secret was saved as a whole command or header line (for
      // example the "curl ... Authorization: Bearer <token>" test snippet
      // Cloudflare shows next to a new token), find the token inside it so
      // this check can still test everything downstream. The game itself
      // never does this: it sends the secret exactly as stored.
      const embedded = stored.match(/Bearer\s+([^\s"'\\]+)/i)?.[1] ?? null;
      const tok = embedded && embedded !== stored.trim() ? embedded : stored;
      const gatewayAccountId = this.env.OPENAI_BASE_URL.match(/\/v1\/([0-9a-f]{32})\//)?.[1] ?? null;
      const verify = async (url: string): Promise<string> => {
        try {
          const r = await fetch(url, { headers: { Authorization: `Bearer ${tok.trim()}` } });
          const j = (await r.json()) as { success?: boolean; result?: { status?: string }; errors?: { message?: string }[] };
          return j.success ? `valid (${j.result?.status ?? "?"})` : `rejected: ${j.errors?.[0]?.message ?? r.status}`;
        } catch (err) {
          return `check failed: ${String(err)}`;
        }
      };
      const info = {
        endpoint,
        model,
        unifiedBilling: this.env.AIG_UNIFIED_BILLING === "true",
        hasGatewayToken: Boolean(this.env.CF_AIG_TOKEN),
        gatewayAccountId,
        tokenShape: {
          length: stored.length,
          looksLikeUrl: /^https?:/i.test(stored.trim()),
          startsWithCurl: /^curl\b/i.test(stored.trim()),
          hasBearerPrefix: /^bearer\s/i.test(stored.trim()),
          hasWhitespace: /\s/.test(stored),
          looksLikeId: /^[0-9a-f]{32}$/i.test(stored.trim()),
          parts: stored.trim().split(/\s+/).length,
        },
        // True when the check had to dig the token out of a longer pasted
        // string. The secret then needs re-saving as the token alone.
        usedEmbeddedToken: tok !== stored,
        embeddedTokenLength: tok !== stored ? tok.length : null,
        tokenCheck: tok
          ? {
              asAccountToken: gatewayAccountId
                ? await verify(`https://api.cloudflare.com/client/v4/accounts/${gatewayAccountId}/tokens/verify`)
                : "no account id in OPENAI_BASE_URL",
              asUserToken: await verify("https://api.cloudflare.com/client/v4/user/tokens/verify"),
            }
          : null,
      };
      try {
        const resp = await openai.chat.completions.create(
          {
            model,
            max_completion_tokens: 200,
            messages: [{ role: "user", content: "Reply with the single word: ok" }],
          },
          tok ? { headers: { "cf-aig-authorization": `Bearer ${tok.trim()}` } } : undefined,
        );
        return Response.json({
          ok: true,
          ...info,
          reply: resp.choices[0]?.message?.content ?? null,
          servedModel: resp.model,
        });
      } catch (err) {
        const e = err as { status?: number; message?: string; code?: string | null; error?: unknown };
        return Response.json(
          { ok: false, ...info, status: e.status ?? null, code: e.code ?? null, message: e.message ?? String(err), detail: e.error ?? null },
          { status: 502 }
        );
      }
    }

    if (path === "/halt" && request.method === "POST") {
      const current = await db.getGameStatus();
      if (current !== "running") {
        return Response.json({ error: `Cannot halt game in ${current} state` }, { status: 400 });
      }
      await db.setGameStatus("halted");
      // Backstop: if nobody resumes or resets, the alarm wipes coach data
      // after ABANDONED_GAME_CLEANUP_MS instead of keeping it indefinitely.
      const abandonAt = Date.now() + ABANDONED_GAME_CLEANUP_MS;
      await db.setGameStateValue("abandon_cleanup_at", String(abandonAt));
      await this.state.storage.setAlarm(abandonAt);
      return Response.json({ status: "halted", tick: await db.getCurrentTick(), autoResetAt: abandonAt });
    }

    if (path === "/resume" && request.method === "POST") {
      const current = await db.getGameStatus();
      if (current !== "halted") {
        return Response.json({ error: `Cannot resume game in ${current} state` }, { status: 400 });
      }
      await db.setGameStatus("running");
      await this.env.DB.prepare("DELETE FROM game_state WHERE key = 'abandon_cleanup_at'").run();
      // Realign game-start time so cadence resumes from where we left off
      // (rather than racing forward to "catch up" the pause duration).
      const interval = parseInt(this.env.TICK_INTERVAL_MS, 10);
      const tick = await db.getCurrentTick();
      await db.setGameStateValue("game_started_at", String(Date.now() - tick * interval));
      await this.state.storage.setAlarm(Date.now() + 100);
      return Response.json({ status: "running" });
    }

    if (path === "/end" && request.method === "POST") {
      await db.setGameStatus("ended");
      // Same data handling as a natural end: drop passwords + live
      // directives now, schedule the full wipe for an hour out.
      await this.clearPerGameState();
      const cleanupAt = await this.schedulePostGameCleanup(db, POST_GAME_CLEANUP_MS);
      return Response.json({ status: "ended", tick: await db.getCurrentTick(), cleanupAt });
    }

    if (path === "/tick" && request.method === "POST") {
      // Manual tick trigger for smoke testing without waiting for the alarm.
      // Uses the same round-robin picker as the alarm (5 agents per tick).
      if (this.tickInFlight) {
        return Response.json({ error: "Tick already in progress" }, { status: 409 });
      }
      const activeAgentIds = await this.pickActiveAgentsForRoundRobin(5);
      await this.runTick(activeAgentIds);
      return Response.json({ ok: true, tick: await db.getCurrentTick(), activeAgents: activeAgentIds });
    }

    // Reset the game: clears events/ticker/action_logs/leaked_emails, resets
    // agent prestige/status/allies, drops the new_initiative flag, halts any
    // pending alarm, and resets the DO's in-memory random-events state.
    //
    // Preserves: agents.claimed_by/claimed_by_name (so humans stay attached
    // across runs), agents on-chain DLBR balances (those are testnet
    // assets — left alone unless ?wipe_balances=true is added later).
    //
    // Refuses to run while status === "running"; halt first.
    if (path === "/reset" && request.method === "POST") {
      const normalize = url.searchParams.get("normalize") === "true";
      const targetParam = url.searchParams.get("target");
      const target = targetParam ? parseFloat(targetParam) : 200;
      const current = await db.getGameStatus();
      if (current === "running") {
        return Response.json(
          { error: "Halt the game before resetting (POST /admin/halt or click Pause first)" },
          { status: 400 }
        );
      }
      // Reset always wipes claims and password hashes together (issue #2).
      // The retreat is a single-session event; no need to preserve coaches
      // across reset boundaries. Slots are released so anyone can re-claim
      // for the next game.
      const result = await this.performReset({ normalizeBalances: normalize, target, broadcastNotice: "Game reset by admin. Cycle 0. Status: setup." });
      return Response.json({
        ok: true,
        status: "setup",
        tick: 0,
        wipedClaims: true,
        normalized: normalize,
        normalize: result,
        next: "POST /admin/start to begin a fresh game",
      });
    }

    // Dump the full game record as JSON — actions, events, and a stripped
    // agent roster (no secret keys, no owner emails). Designed for end-of-game
    // analysis: pull this before the post-game cleanup alarm wipes the tables.
    if (path === "/snapshot" && request.method === "GET") {
      const [actionsRes, eventsRes, agentsRes, statusVal, tickVal] = await Promise.all([
        this.env.DB.prepare("SELECT id, tick, agent_id, action_type, action_data, reasoning, outcome, prestige_change, tx_hash, created_at FROM action_logs ORDER BY tick ASC, id ASC").all(),
        this.env.DB.prepare("SELECT id, tick, timestamp, type, agent_id, target_id, description, prestige_change, tx_hash, settlement_time, reasoning, parent_event_id, action_type, target_name, action_detail FROM events ORDER BY tick ASC, timestamp ASC").all(),
        this.env.DB.prepare("SELECT id, persona_id, name, title, prestige, status_effects, allies, pending_alliance, claimed_by_name FROM agents").all(),
        db.getGameStatus(),
        db.getCurrentTick(),
      ]);
      return Response.json({
        snapshotAt: new Date().toISOString(),
        status: statusVal,
        tick: tickVal,
        agents: agentsRes.results,
        actions: actionsRes.results,
        events: eventsRes.results,
        counts: {
          agents: agentsRes.results.length,
          actions: actionsRes.results.length,
          events: eventsRes.results.length,
        },
      });
    }

    // Coach awards — post-game ceremony. Pulls every (coach, directive)
    // pair from action_logs (each row carries directive_at_action), groups
    // by coach, hands the corpus to the LLM with a judging rubric, returns
    // ranked categories. Host opens /awards.html to project. Safe to call
    // while game is ended OR halted; refuses on setup (nothing to judge).
    if (path === "/judge-directives" && request.method === "POST") {
      const status = await db.getGameStatus();
      if (status === "setup") {
        return Response.json({ error: "No game data to judge — start a game first." }, { status: 400 });
      }
      const rows = await this.env.DB.prepare(
        `SELECT a.id AS agentId, a.name AS agentName, a.claimed_by_name AS coachName,
                al.directive_at_action AS directive,
                MIN(al.tick) AS firstTick, COUNT(*) AS persistedTicks
         FROM action_logs al
         JOIN agents a ON a.id = al.agent_id
         WHERE al.directive_at_action IS NOT NULL
           AND TRIM(al.directive_at_action) <> ''
           AND a.claimed_by_name IS NOT NULL
         GROUP BY a.id, al.directive_at_action
         ORDER BY a.id, MIN(al.tick) ASC`
      ).all<any>();

      const byCoach = new Map<string, {
        coachName: string;
        agentId: string;
        agentName: string;
        directives: Array<{ text: string; firstTick: number; persistedTicks: number }>;
      }>();
      for (const r of rows.results || []) {
        const key = r.coachName;
        if (!byCoach.has(key)) {
          byCoach.set(key, { coachName: r.coachName, agentId: r.agentId, agentName: r.agentName, directives: [] });
        }
        byCoach.get(key)!.directives.push({
          text: r.directive,
          firstTick: r.firstTick,
          persistedTicks: r.persistedTicks,
        });
      }
      const coaches = Array.from(byCoach.values());
      if (coaches.length === 0) {
        return Response.json({ error: "No coached directives found in this game." }, { status: 400 });
      }

      // Coach names never go to the model. The prompt uses stand-in labels
      // ("Coach-01"); real names are swapped back into the response below.
      const labelFor = new Map<string, string>();
      coaches.forEach((c, i) => labelFor.set(c.coachName, `Coach-${String(i + 1).padStart(2, "0")}`));
      const judgePrompt = buildJudgePrompt(
        coaches.map((c) => ({ ...c, coachName: labelFor.get(c.coachName)! }))
      );
      const openai = makeOpenAI({
        openaiBaseUrl: this.env.OPENAI_BASE_URL,
        openaiApiKey: this.env.OPENAI_API_KEY,
        cfAigToken: this.env.CF_AIG_TOKEN,
        unifiedBilling: this.env.AIG_UNIFIED_BILLING === "true",
      });

      try {
        const llmResp = await openai.chat.completions.create({
          model: "openai/gpt-5.5",
          max_completion_tokens: 3000,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: "You are the host of a corporate-satire awards ceremony. Punchy, in-the-moment, no-fluff. Output strictly the JSON the user asks for." },
            { role: "user", content: judgePrompt },
          ],
        });
        const content = llmResp.choices[0]?.message?.content || "{}";
        let parsed: unknown;
        try {
          parsed = JSON.parse(content);
        } catch {
          return Response.json({ error: "Judge returned malformed JSON", raw: content.slice(0, 500) }, { status: 502 });
        }
        const relabel = (v: unknown): unknown => {
          if (typeof v === "string") {
            let out = v;
            for (const [name, label] of labelFor) out = out.split(label).join(name);
            return out;
          }
          if (Array.isArray(v)) return v.map(relabel);
          if (v && typeof v === "object") {
            return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, relabel(x)]));
          }
          return v;
        };
        return Response.json({ ok: true, coaches, awards: relabel(parsed) });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return Response.json({ error: `Judge call failed: ${msg}` }, { status: 502 });
      }
    }

    // Postpone the post-game cleanup. Use when the host needs the game record
    // (awards ceremony, analysis) past the one-hour window. This no longer
    // cancels the wipe outright: coach names, emails and directives are still
    // deleted ABANDONED_GAME_CLEANUP_MS from now, or sooner via /admin/reset.
    if (path === "/cancel-cleanup" && request.method === "POST") {
      const pending = await this.state.storage.getAlarm();
      const cleanupAt = await this.schedulePostGameCleanup(db, ABANDONED_GAME_CLEANUP_MS);
      return Response.json({
        ok: true,
        previousAlarmAt: pending,
        cleanupAt,
        note: "Post-game cleanup postponed, not cancelled. It will run at cleanupAt; call /admin/reset to wipe sooner.",
      });
    }

    // Moderation: remove a coach's directive. Clears the live directive and
    // blanks it in the action history so it no longer shows on the public
    // directives page or reaches the awards judge.
    if (path === "/clear-directive" && request.method === "POST") {
      let body: { agentId?: string };
      try { body = await request.json(); } catch { return Response.json({ error: "invalid JSON body" }, { status: 400 }); }
      if (!body.agentId) return Response.json({ error: "agentId required" }, { status: 400 });
      const agent = await db.getAgent(body.agentId);
      if (!agent) return Response.json({ error: "agent not found" }, { status: 404 });
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM game_state WHERE key = ?").bind(`directive_${body.agentId}`),
        this.env.DB.prepare("UPDATE action_logs SET directive_at_action = NULL, directive_alignment = NULL WHERE agent_id = ?").bind(body.agentId),
      ]);
      return Response.json({ ok: true, agentId: body.agentId, cleared: true });
    }

    // Moderation: remove a coach from a manager. Deletes their name, email,
    // password hash and directives; the manager plays on autonomously. Works
    // in any game state (the public /api/release refuses mid-game).
    if (path === "/release-claim" && request.method === "POST") {
      let body: { agentId?: string };
      try { body = await request.json(); } catch { return Response.json({ error: "invalid JSON body" }, { status: 400 }); }
      if (!body.agentId) return Response.json({ error: "agentId required" }, { status: 400 });
      const agent = await db.getAgent(body.agentId);
      if (!agent) return Response.json({ error: "agent not found" }, { status: 404 });
      await this.env.DB.batch([
        this.env.DB.prepare("UPDATE agents SET claimed_by = NULL, claimed_by_name = NULL WHERE id = ?").bind(body.agentId),
        this.env.DB.prepare("DELETE FROM game_state WHERE key IN (?, ?)").bind(`password_${body.agentId}`, `directive_${body.agentId}`),
        this.env.DB.prepare("UPDATE action_logs SET directive_at_action = NULL, directive_alignment = NULL WHERE agent_id = ?").bind(body.agentId),
      ]);
      return Response.json({ ok: true, agentId: body.agentId, released: true });
    }

    // Bring every agent's DLBR balance to a target. Burns from agents who
    // are above (in parallel — distinct source accounts), then mints from
    // the issuer to agents who are below (sequential — single source means
    // shared sequence number). Body: {"target": 200}
    if (path === "/normalize" && request.method === "POST") {
      const status = await db.getGameStatus();
      if (status === "running") {
        return Response.json(
          { error: "Halt the game before normalizing balances." },
          { status: 400 }
        );
      }
      if (!this.env.ASSET_ISSUER_SECRET) {
        return Response.json(
          { error: "ASSET_ISSUER_SECRET not configured on the orchestrator" },
          { status: 500 }
        );
      }

      const body = await request.json().catch(() => ({})) as { target?: number };
      const target = typeof body.target === "number" && body.target > 0 ? body.target : 200;
      const stellar = this.makeStellar();
      const agents = await db.getAllAgents();

      // Snapshot balances in parallel.
      const snapshot = await Promise.all(
        agents.map(async (a) => ({ agent: a, balance: await stellar.getAssetBalance(a.publicKey) }))
      );

      const burns: Array<{ name: string; amount: number; txHash?: string; error?: string }> = [];
      const mints: Array<{ name: string; amount: number; txHash?: string; error?: string }> = [];

      // Burns: distinct source accounts → parallelize.
      await Promise.all(
        snapshot
          .filter((e) => target - e.balance < -0.01)
          .map(async (e) => {
            const amount = Math.round((e.balance - target) * 100) / 100;
            try {
              const txHash = await stellar.burn(e.agent.secretKey, amount);
              burns.push({ name: e.agent.name, amount, txHash });
            } catch (err) {
              burns.push({ name: e.agent.name, amount, error: String(err) });
            }
          })
      );

      // Mints: shared source (issuer), must serialize.
      for (const e of snapshot) {
        const amount = Math.round((target - e.balance) * 100) / 100;
        if (amount <= 0.01) continue;
        try {
          const txHash = await stellar.sendAsset(this.env.ASSET_ISSUER_SECRET, e.agent.publicKey, amount);
          mints.push({ name: e.agent.name, amount, txHash });
        } catch (err) {
          mints.push({ name: e.agent.name, amount, error: String(err) });
        }
      }

      return Response.json({ ok: true, target, burns, mints, agents: snapshot.length });
    }

    return new Response("not found", { status: 404 });
  }

  // ----- API endpoints ------------------------------------------------------

  private async handleApi(url: URL, request: Request): Promise<Response> {
    const db = new Db(this.env.DB);
    const stellar = this.makeStellar();
    const path = url.pathname.replace(/^\/api/, "");

    // Roster: agent list with persona traits + live stats + claim status.
    if (path === "/agents" && request.method === "GET") {
      const agents = await db.getAllAgents();
      const total = agents.length;
      const enriched = await Promise.all(
        agents.map(async (a, idx) => {
          const persona = getPersona(a.personaId);
          // Directive is public on the dashboard / directive screen in
          // retreat mode (no longer a private "owner-only" field).
          const directive = (await db.getGameStateValue(`directive_${a.id}`)) || null;
          return {
            id: a.id,
            name: a.name,
            title: a.title,
            traits: persona?.traits ?? null,
            backstory: persona?.backstory ?? null,
            quirk: persona?.quirk ?? null,
            speechStyle: persona?.speechStyle ?? null,
            prestige: a.prestige,
            balance: await stellar.getAssetBalance(a.publicKey),
            statusEffects: a.statusEffects,
            allies: a.allies,
            claimed: !!a.claimedByName,
            claimedByName: a.claimedByName,
            directive,
            rank: idx + 1,
            total,
            explorerUrl: stellar.getExplorerAccountUrl(a.publicKey),
          };
        })
      );
      return Response.json({ agents: enriched, tick: await db.getCurrentTick(), status: await db.getGameStatus() });
    }

    // Single agent detail with recent activity.
    const agentMatch = path.match(/^\/agent\/([a-z_]+)$/);
    if (agentMatch && request.method === "GET") {
      const agentId = agentMatch[1];
      const agent = await db.getAgent(agentId);
      if (!agent) return new Response("not found", { status: 404 });

      const all = await db.getAllAgents();
      const total = all.length;
      const rank = all.findIndex((a) => a.id === agent.id) + 1;
      const persona = getPersona(agent.personaId);
      const recentActions = await db.getRecentActionLogsForAgent(agent.id, 12);
      const inboundEvents = await db.getEventsTargetingAgent(agent.id, 12);
      const idToName = new Map(all.map((a) => [a.id, a.name]));
      const balance = await stellar.getAssetBalance(agent.publicKey);
      const gameStatus = await db.getGameStatus();
      const currentTick = await db.getCurrentTick();

      // Retreat mode: directive is public on the dashboard (the directive
      // screen shows them verbatim) so we surface it for everyone. The
      // `activated` flag signals to the agent.html state machine whether
      // the slot has a password set yet.
      const claimed = !!agent.claimedByName;
      const activated = claimed && !!(await db.getGameStateValue(`password_${agent.id}`));
      const directive = (await db.getGameStateValue(`directive_${agent.id}`)) || null;
      const coachingOpen = gameStatus === "running" || gameStatus === "halted";

      return Response.json({
        id: agent.id,
        name: agent.name,
        title: agent.title,
        traits: persona?.traits ?? null,
        backstory: persona?.backstory ?? null,
        quirk: persona?.quirk ?? null,
        speechStyle: persona?.speechStyle ?? null,
        prestige: agent.prestige,
        balance,
        rank,
        total,
        statusEffects: agent.statusEffects,
        allies: agent.allies,
        claimed,
        claimedByName: agent.claimedByName,
        activated,
        gameStatus,
        currentTick,
        coachingWindow: { open: coachingOpen, alwaysOpen: true },
        directive,
        explorerUrl: stellar.getExplorerAccountUrl(agent.publicKey),
        recentActions: recentActions.map((r) => ({
          tick: r.tick,
          actionType: r.action_type,
          outcome: r.outcome,
          reasoning: r.reasoning,
          prestigeChange: r.prestige_change,
          txHash: r.tx_hash,
          directiveAlignment: r.directive_alignment,
          directiveAtAction: r.directive_at_action,
        })),
        // Things done *to* this agent (target_id = me). Top-level events only
        // — no sub-events — so the activity feed doesn't double-count one
        // sabotage as multiple inbound rows.
        inboundEvents: inboundEvents.map((e) => ({
          tick: e.tick,
          actorId: e.agentId ?? null,
          actorName: e.agentId ? (idToName.get(e.agentId) || e.agentId) : null,
          actionType: e.actionType,
          description: e.description,
          reasoning: e.reasoning,
          // Note: prestigeChange on the event is the *actor's* delta; the
          // target's hit lives in their separate prestige update (already
          // reflected in the agent's current score).
        })),
      });
    }

    // Claim flow — atomic.
    if (path === "/claim" && request.method === "POST") {
      // Public-mode claim: atomic claim+activate with name + password.
      // Email is switched off while the EMAIL binding is absent: the form
      // doesn't ask for an address, and any address sent anyway is discarded
      // rather than stored. With the binding present, an address is optional
      // and gets the five status updates.
      let body: { agentId?: string; name?: string; email?: string; password?: string };
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const { agentId, name, email, password } = body;
      if (!agentId || !name || !password) {
        return Response.json({ error: "agentId, name, and password are all required" }, { status: 400 });
      }
      if (password.length < PASSWORD_MIN_LENGTH || password.length > PASSWORD_MAX_LENGTH) {
        return Response.json(
          { error: `password must be ${PASSWORD_MIN_LENGTH}-${PASSWORD_MAX_LENGTH} characters` },
          { status: 400 }
        );
      }
      const trimmedName = name.trim().slice(0, 80);
      if (trimmedName.length === 0) {
        return Response.json({ error: "name is required" }, { status: 400 });
      }
      let trimmedEmail: string | null = null;
      if (this.env.EMAIL && typeof email === "string" && email.trim().length > 0) {
        trimmedEmail = email.trim().slice(0, 200);
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
          return Response.json({ error: "email looks invalid" }, { status: 400 });
        }
      }

      const claimStatus = await db.getGameStatus();
      if (claimStatus !== "setup") {
        return Response.json(
          {
            error: `Claims are only open between rounds (current status: ${claimStatus}).`,
            status: claimStatus,
          },
          { status: 400 }
        );
      }

      // CPU-expensive PBKDF2 hashing FIRST — before touching D1. If the
      // Worker dies during hashing (CPU budget, network, etc.) no agent row
      // is left in a half-claimed state. Game-3 stuck-claim incident: the
      // pre-fix flow UPDATEd agents before hashing, and a mid-handler death
      // committed the claim without a password, blocking re-claim.
      let hash: string;
      try {
        hash = await hashPassword(password);
      } catch (err) {
        console.error("[claim] password hashing failed:", err);
        return Response.json({ error: "could not hash password; please try again" }, { status: 500 });
      }

      // Atomic batch: agent claim AND password write commit together (D1
      // batch runs in an implicit transaction). If the Worker dies between
      // the two writes, neither lands — no more stuck-claim states.
      // The agent UPDATE's WHERE-IS-NULL clause still gives us atomic
      // first-claim-wins semantics under concurrent claims.
      const batchResults = await this.env.DB.batch([
        this.env.DB
          .prepare(
            "UPDATE agents SET claimed_by_name = ?, claimed_by = ? WHERE id = ? AND claimed_by_name IS NULL"
          )
          .bind(trimmedName, trimmedEmail, agentId),
        this.env.DB
          .prepare("INSERT OR REPLACE INTO game_state (key, value) VALUES (?, ?)")
          .bind(`password_${agentId}`, hash),
      ]);
      const changes = batchResults[0]?.meta?.changes ?? 0;
      if (changes === 0) {
        // Agent was already claimed — the password_<id> row written in this
        // batch is now orphaned. Clean it up so the actual claimer's password
        // (if any) isn't clobbered by this attempt's hash.
        await this.env.DB
          .prepare("DELETE FROM game_state WHERE key = ? AND value = ?")
          .bind(`password_${agentId}`, hash)
          .run();
        const a = await db.getAgent(agentId);
        if (!a) return Response.json({ error: "agent not found" }, { status: 404 });
        return Response.json(
          { error: "agent already claimed", claimedByName: a.claimedByName },
          { status: 409 }
        );
      }

      // First claim opens the lobby: set lobby_opened_at + record the agent
      // who opened it (so that coach can skip the wait with their password)
      // and schedule the start-of-game alarm. Subsequent claims piggyback.
      const existingLobbyOpen = await db.getGameStateValue("lobby_opened_at");
      const lobbyDurationMs = parseInt(this.env.LOBBY_DURATION_MS, 10);
      let lobbyOpenedAt: number;
      if (!existingLobbyOpen) {
        lobbyOpenedAt = Date.now();
        await db.setGameStateValue("lobby_opened_at", String(lobbyOpenedAt));
        await db.setGameStateValue("lobby_opened_by", agentId);
        await this.state.storage.setAlarm(lobbyOpenedAt + lobbyDurationMs);
      } else {
        lobbyOpenedAt = parseInt(existingLobbyOpen, 10);
      }

      // Claim confirmation — the first of five emails. Sent in the background
      // so a slow or failed send never blocks or fails the claim. Skipped
      // while email is switched off.
      const emailBinding = this.env.EMAIL;
      const confirmTo = trimmedEmail;
      if (emailBinding && confirmTo) this.state.waitUntil(
        (async () => {
          try {
            const all = await db.getAllAgents();
            const claimedAgent = all.find((a) => a.id === agentId);
            if (!claimedAgent) return;
            const balance = await this.makeStellar().getAssetBalance(claimedAgent.publicKey);
            const tmpl = claimConfirmationEmail({
              agent: claimedAgent,
              balance,
              rank: all.findIndex((a) => a.id === agentId) + 1,
              total: all.length,
              claimerName: trimmedName,
            });
            await sendEmail(emailBinding, { ...tmpl, to: confirmTo });
          } catch (err) {
            console.error(`[email] claim confirmation for ${agentId} failed:`, err);
          }
        })()
      );

      return Response.json({
        ok: true,
        agentId,
        claimedByName: trimmedName,
        activated: true,
        lobbyOpenedAt,
        lobbyStartsAt: lobbyOpenedAt + lobbyDurationMs,
      });
    }

    // Start the game early — only the coach who opened the lobby (first
    // claimer) can do this, gated by their password. Skips the 30-min wait.
    // Falls back to the natural lobby alarm if anyone misuses it.
    if (path === "/start-game" && request.method === "POST") {
      let body: { agentId?: string; password?: string };
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const { agentId, password } = body;
      if (!agentId || !password) {
        return Response.json({ error: "agentId and password both required" }, { status: 400 });
      }

      const status = await db.getGameStatus();
      if (status !== "setup") {
        return Response.json({ error: `Game is already ${status}.` }, { status: 400 });
      }
      const lobbyOpenedBy = await db.getGameStateValue("lobby_opened_by");
      if (!lobbyOpenedBy) {
        return Response.json({ error: "No lobby is open — claim a manager first." }, { status: 400 });
      }
      if (lobbyOpenedBy !== agentId) {
        return Response.json(
          { error: "Only the coach who opened the lobby can start the game early." },
          { status: 403 }
        );
      }
      const storedHash = await db.getGameStateValue(`password_${agentId}`);
      if (!storedHash || !(await verifyPassword(password, storedHash))) {
        return Response.json({ error: "password does not match the claim record" }, { status: 403 });
      }

      const { hrFunding } = await this.startGame(db);
      return Response.json({
        ok: true,
        status: "running",
        startedAt: new Date().toISOString(),
        hrFunding,
      });
    }

    // Release a claim. Allowed only when the game is NOT running. Auth via
    // password (the same one set at claim time).
    if (path === "/release" && request.method === "POST") {
      const status = await db.getGameStatus();
      if (status === "running") {
        return Response.json(
          { error: "Cannot release a manager while a cycle is in progress. Try after halt or end-of-game." },
          { status: 400 }
        );
      }

      let body: { agentId?: string; password?: string };
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const { agentId, password } = body;
      if (!agentId || !password) {
        return Response.json({ error: "agentId and password both required" }, { status: 400 });
      }

      const claimedAgent = await db.getAgent(agentId);
      if (!claimedAgent) return Response.json({ error: "agent not found" }, { status: 404 });
      if (!claimedAgent.claimedByName) {
        return Response.json({ error: "agent is not claimed" }, { status: 400 });
      }
      const storedHash = await db.getGameStateValue(`password_${agentId}`);
      if (!storedHash || !(await verifyPassword(password, storedHash))) {
        return Response.json({ error: "password does not match the claim record" }, { status: 403 });
      }

      const releasedFromName = claimedAgent.claimedByName;
      await this.env.DB
        .prepare("UPDATE agents SET claimed_by = NULL, claimed_by_name = NULL WHERE id = ?")
        .bind(agentId)
        .run();
      // Stale password cleanup: /release used to leave the password_<id>
      // row in game_state. Harmless but cruft.
      await this.env.DB
        .prepare("DELETE FROM game_state WHERE key = ?")
        .bind(`password_${agentId}`)
        .run();

      // Lobby-opener release: if this agent opened the lobby AND no other
      // agents are claimed, cancel the auto-start alarm + clear the lobby
      // state. Without this, releasing as the only claimer leaves a ghost
      // alarm that fires 30 min later and starts a 0-coach game (game-3
      // post-mortem incident).
      const lobbyOpenedBy = await db.getGameStateValue("lobby_opened_by");
      if (lobbyOpenedBy === agentId) {
        const remainingClaims = await this.env.DB
          .prepare("SELECT COUNT(*) AS n FROM agents WHERE claimed_by_name IS NOT NULL")
          .first<{ n: number }>();
        if ((remainingClaims?.n ?? 0) === 0) {
          await this.state.storage.deleteAlarm();
          await this.env.DB
            .prepare("DELETE FROM game_state WHERE key IN ('lobby_opened_at', 'lobby_opened_by')")
            .run();
          console.log(`[release] lobby-opener ${agentId} released as sole claimer; cancelled auto-start alarm + cleared lobby state.`);
        }
      }

      return Response.json({ ok: true, agentId, releasedFrom: releasedFromName });
    }

    // Retreat-mode coaching: always-open. Claimer submits a directive at
    // any tick; it persists until overwritten or DELETE'd. Auth via password
    // (set at claim time). Cap 280 chars.
    if (path === "/directive" && (request.method === "POST" || request.method === "DELETE")) {
      let body: { agentId?: string; password?: string; directive?: string };
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "invalid JSON body" }, { status: 400 });
      }
      const { agentId, password } = body;
      if (!agentId || !password) {
        return Response.json({ error: "agentId and password both required" }, { status: 400 });
      }

      const directiveAgent = await db.getAgent(agentId);
      if (!directiveAgent) return Response.json({ error: "agent not found" }, { status: 404 });
      if (!directiveAgent.claimedByName) {
        return Response.json({ error: "agent is not claimed" }, { status: 400 });
      }
      const storedHash = await db.getGameStateValue(`password_${agentId}`);
      if (!storedHash || !(await verifyPassword(password, storedHash))) {
        return Response.json({ error: "password does not match the claim record" }, { status: 403 });
      }

      const status = await db.getGameStatus();
      const currentTick = await db.getCurrentTick();
      if (status !== "running" && status !== "halted") {
        return Response.json(
          { error: `Coaching unavailable: game is ${status}.`, currentTick, status },
          { status: 400 }
        );
      }

      const key = `directive_${agentId}`;
      if (request.method === "DELETE") {
        await this.env.DB.prepare("DELETE FROM game_state WHERE key = ?").bind(key).run();
        return Response.json({ ok: true, cleared: true });
      }

      const text = (body.directive ?? "").trim().slice(0, DIRECTIVE_MAX_LENGTH);
      if (text.length === 0) {
        return Response.json({ error: "directive is empty (DELETE to clear instead)" }, { status: 400 });
      }
      await db.setGameStateValue(key, text);
      return Response.json({ ok: true, directive: text, persistsUntilOverwritten: true });
    }

    // Office politics: current alliances + recent rivalries (anyone who's
    // attacked another agent 2+ times in the last 12 ticks). Used by the
    // dashboard's "Current Alliances" panel.
    if (path === "/relationships" && request.method === "GET") {
      const HOSTILE_ACTIONS = [
        "take_credit", "sabotage_plan", "sensitivity_training", "poison_meeting",
        "send_motivation", "file_complaint", "calendar_conflict", "schedule_conflict",
        "fix_laptop", "whistleblower_bounty",
      ];
      const RIVALRY_LOOKBACK = 12;
      const RIVALRY_THRESHOLD = 2;

      const [agents, currentTick] = await Promise.all([db.getAllAgents(), db.getCurrentTick()]);

      // Alliances: dedupe by canonical pair key (alphabetical).
      const seen = new Set<string>();
      const alliances: Array<{ a: string; aName: string; b: string; bName: string }> = [];
      const nameById = new Map(agents.map((a) => [a.id, a.name]));
      for (const a of agents) {
        for (const allyId of a.allies) {
          const key = [a.id, allyId].sort().join("|");
          if (seen.has(key)) continue;
          seen.add(key);
          const [first, second] = key.split("|");
          alliances.push({
            a: first,
            aName: nameById.get(first) ?? first,
            b: second,
            bName: nameById.get(second) ?? second,
          });
        }
      }

      // Rivalries: group hostile actions by attacker→victim in the last
      // RIVALRY_LOOKBACK ticks; surface pairs with ≥ RIVALRY_THRESHOLD hits.
      const placeholders = HOSTILE_ACTIONS.map(() => "?").join(",");
      const sql = `SELECT agent_id as attacker, json_extract(action_data, '$.target') as victim, COUNT(*) as cnt
                   FROM action_logs
                   WHERE tick > ?
                     AND action_type IN (${placeholders})
                     AND json_extract(action_data, '$.target') IS NOT NULL
                   GROUP BY attacker, victim
                   HAVING cnt >= ?
                   ORDER BY cnt DESC, attacker ASC`;
      const rivalryRows = await this.env.DB
        .prepare(sql)
        .bind(currentTick - RIVALRY_LOOKBACK, ...HOSTILE_ACTIONS, RIVALRY_THRESHOLD)
        .all<{ attacker: string; victim: string; cnt: number }>();
      const rivalries = (rivalryRows.results ?? []).map((r) => ({
        attacker: r.attacker,
        attackerName: nameById.get(r.attacker) ?? r.attacker,
        victim: r.victim,
        victimName: nameById.get(r.victim) ?? r.victim,
        count: r.cnt,
      }));

      return Response.json({
        currentTick,
        alliances,
        rivalries,
        rivalryWindowTicks: RIVALRY_LOOKBACK,
        rivalryThreshold: RIVALRY_THRESHOLD,
      });
    }

    // Latest gossip narrative — refreshed every 4 ticks by the alarm handler.
    // Public read; used by the dashboard's "Gossip with your work bestie" panel.
    // Coaching hints for the agent.html sidebar. Reads the manager's
    // current state and returns 3-4 "Strategic Directives" (multi-turn
    // combo guidance with reasoning). Server-side so the data is fresh +
    // can't be tampered with from the browser.
    if (path === "/coaching-hints" && request.method === "GET") {
      const agentId = url.searchParams.get("agentId");
      if (!agentId) return Response.json({ error: "agentId required" }, { status: 400 });
      const agent = await db.getAgent(agentId);
      if (!agent) return Response.json({ error: "agent not found" }, { status: 404 });
      const allAgents = await db.getAllAgents();
      const tick = await db.getCurrentTick();
      const balance = await this.makeStellar().getAssetBalance(agent.publicKey).catch(() => 0);
      const rank = allAgents.findIndex((a) => a.id === agentId) + 1 || allAgents.length;
      const leader = allAgents[0];
      const gapToLeader = leader ? leader.prestige - agent.prestige : 0;
      const tcCount = parseInt((await db.getGameStateValue(`take_credit_count_${agentId}`)) ?? "0", 10);
      const hailMaryUsed = (await db.getGameStateValue(`hail_mary_used_${agentId}`)) === "yes";
      const boomerangUsed = (await db.getGameStateValue(`boomerang_used_${agentId}`)) === "yes";
      const pulseSurveyUsed = (await db.getGameStateValue(`pulse_survey_used_${agentId}`)) === "yes";
      const has = (t: string) => agent.statusEffects.some((e) => e.type === t);
      const hasDeliverable = has("has_deliverable");
      const isTired = has("tired");
      const hasHrAudit = has("hr_audit");
      const boardReviewActive = tick >= 30 && tick <= 34;
      const documentedTargets = allAgents.filter(
        (a) => a.id !== agentId && a.statusEffects.some((e) => e.type === "marked")
      );
      const qjTargets = allAgents.filter(
        (a) => a.id !== agentId && a.statusEffects.some((e) => e.type === "questionable_judgment")
      );
      const pendingFrom = agent.pendingAlliance
        ? allAgents.find((a) => a.id === agent.pendingAlliance)
        : null;

      // ----- Strategic Directives (3-4 longer combo hints) -----
      type Directive = { text: string; reason: string; priority: number };
      const directives: Directive[] = [];
      if (hasDeliverable) {
        directives.push({
          text: "Book CEO Time this turn before a rival nukes your Deliverable with Schedule Conflict.",
          reason: "Has Deliverable active — +40 prestige waiting to cash in",
          priority: 100,
        });
      }
      if (pendingFrom) {
        directives.push({
          text: `Decide on ${pendingFrom.name}'s alliance offer — accept (+5 both) or reject (they lose 10).`,
          reason: `${pendingFrom.name} proposed a partnership`,
          priority: 95,
        });
      }
      if (documentedTargets.length > 0 && tcCount < 4 && !hasHrAudit) {
        const target = documentedTargets[0];
        directives.push({
          text: `Take Credit against ${target.name} right now — they're Documented, your attempt auto-succeeds for +30.`,
          reason: `${target.name} is Marked + you have ${4 - tcCount} Take Credit plays left`,
          priority: 93,
        });
      }
      if (boardReviewActive) {
        directives.push({
          text: "Board Strategy Review is ACTIVE — every prestige change is doubled. Run an aggressive combo or Strategy Report cash-in NOW.",
          reason: "Doubled-stakes window (ticks 30-34)",
          priority: 92,
        });
      }
      if (hasHrAudit) {
        directives.push({
          text: "Take Credit is locked. Focus on prestige-positive plays: Strategy Report → Book CEO chain, or Office Party for broad-field gain.",
          reason: "On HR Audit — Take Credit unavailable",
          priority: 85,
        });
      }
      if (balance < 30) {
        directives.push({
          text: `Refill budget first — Expense Report (+40 DLBR, safe) then chain into Strategy Report → Book CEO (70 DLBR total → +75 prestige).`,
          reason: `Only ${balance.toFixed(0)} DLBR on hand; combo paths need budget`,
          priority: 82,
        });
      }
      if (isTired) {
        directives.push({
          text: "Recover from Hit the Wall — Shotgun a Red Bull (free), or Cry in the Stairwell for a chance at +20 sympathy prestige.",
          reason: "Tired status decays prestige -3/cycle until cleared",
          priority: 80,
        });
      }
      if (rank >= 4 && leader && leader.prestige - agent.prestige > 30 && !pulseSurveyUsed && balance >= 25) {
        directives.push({
          text: `You have an Anonymous Pulse Survey unused — costs 25 DLBR, drops ${leader.name} by 50 prestige. One-shot, perfect for now.`,
          reason: `Rank ${rank}, ${leader.prestige - agent.prestige} behind leader`,
          priority: 88,
        });
      }
      if (rank === 1) {
        directives.push({
          text: "Defend the lead — Strategy Report + alliance maintenance, no cute attacks. The mid-pack is hunting you.",
          reason: "You're the leader",
          priority: 70,
        });
      }
      if (rank >= 2 && rank <= 5 && gapToLeader > 0 && balance >= 40 && !hasHrAudit) {
        directives.push({
          text: `Combo on ${leader.name}: Sabotage Plan this turn (40 DLBR), then Take Credit next turn for a guaranteed +30 to you + -10 to them. 40-point swing.`,
          reason: `Rank ${rank} — striking distance of the leader (${gapToLeader} prestige gap)`,
          priority: 75,
        });
      }
      if (rank > 5 && agent.prestige < 30 && tick > 10) {
        const opts: string[] = [];
        if (!boomerangUsed) opts.push("Boomerang (free, prestige → 75)");
        if (!hailMaryUsed) opts.push("Hail Mary Idea (free, 30% +50)");
        opts.push("Cry in the Stairwell (free, 20% chance of +20)");
        directives.push({
          text: `Comeback paths: ${opts.join(" • ")}. Aggressive attacks from rank ${rank} usually backfire.`,
          reason: `Bottom half + low prestige (${agent.prestige}); comeback tools beat attrition`,
          priority: 68,
        });
      }
      if (tcCount === 3 && documentedTargets.length === 0 && qjTargets.length === 0) {
        directives.push({
          text: "Save your last Take Credit for a chained kill — pair with Sabotage Plan or Spread Rumor for guaranteed prestige.",
          reason: `Only ${4 - tcCount} Take Credit left this game; raw rolls are EV-negative`,
          priority: 72,
        });
      }
      if (agent.allies.length < 3 && tick < 30 && directives.length < 2) {
        directives.push({
          text: "Build a partnership base — 3 alliances = Well-Allied (halves incoming attack damage). Schmooze available rivals while early-game prices are stable.",
          reason: `${agent.allies.length}/3 alliances; Well-Allied is the best passive defense`,
          priority: 55,
        });
      }
      if (tick <= 5 && directives.length === 0) {
        directives.push({
          text: "Open with a foundation play: Strategy Report (+35 prestige + Deliverable for a future CEO meeting) or propose an alliance to start building toward Well-Allied.",
          reason: "Game just started; first impressions stick",
          priority: 50,
        });
      }
      directives.sort((a, b) => b.priority - a.priority);
      const strategicDirectives = directives.slice(0, 4).map(({ text, reason }) => ({ text, reason }));

      return Response.json({
        strategicDirectives,
      });
    }

    // Coach alignment leaderboard. Aggregates each claimed agent's
    // followed/tilted/defied counts from action_logs so the directives page
    // can rank coaches by how well their manager actually followed them.
    if (path === "/coach-alignment" && request.method === "GET") {
      const rows = await this.env.DB.prepare(
        `SELECT
           al.agent_id,
           a.name AS agent_name,
           a.claimed_by_name AS coach_name,
           SUM(CASE WHEN al.directive_alignment = 'followed' THEN 1 ELSE 0 END) AS followed,
           SUM(CASE WHEN al.directive_alignment = 'tilted'   THEN 1 ELSE 0 END) AS tilted,
           SUM(CASE WHEN al.directive_alignment = 'defied'   THEN 1 ELSE 0 END) AS defied,
           COUNT(*) FILTER (WHERE al.directive_at_action IS NOT NULL) AS coached_actions
         FROM action_logs al
         JOIN agents a ON a.id = al.agent_id
         WHERE a.claimed_by_name IS NOT NULL
         GROUP BY al.agent_id`
      ).all<{
        agent_id: string; agent_name: string; coach_name: string;
        followed: number; tilted: number; defied: number; coached_actions: number;
      }>();
      const board = (rows.results ?? []).map((r) => {
        const total = (r.followed ?? 0) + (r.tilted ?? 0) + (r.defied ?? 0);
        return {
          agentId: r.agent_id,
          agentName: r.agent_name,
          coachName: r.coach_name,
          followed: r.followed ?? 0,
          tilted: r.tilted ?? 0,
          defied: r.defied ?? 0,
          totalCoachedActions: total,
          followedPct: total > 0 ? Math.round((r.followed / total) * 100) : null,
        };
      }).sort((a, b) => (b.followedPct ?? -1) - (a.followedPct ?? -1));
      return Response.json({ board });
    }

    if (path === "/gossip" && request.method === "GET") {
      const [text, tickStr, generatedAt] = await Promise.all([
        db.getGameStateValue("latest_gossip"),
        db.getGameStateValue("latest_gossip_tick"),
        db.getGameStateValue("latest_gossip_at"),
      ]);
      return Response.json({
        text: text || null,
        tick: tickStr ? parseInt(tickStr, 10) || null : null,
        generatedAt: generatedAt || null,
      });
    }

    if (path === "/state") {
      const [agents, status, tick, recentEvents, ticker, stats, storageAlarm, turnOrderRaw, turnIndexRaw, gameStartedAtRaw, lobbyOpenedAtRaw, lobbyOpenedByRaw] = await Promise.all([
        db.getAllAgents(),
        db.getGameStatus(),
        db.getCurrentTick(),
        db.getRecentEvents(300),
        db.getRecentTickerEntries(200),
        db.getTickerStats(),
        // DO storage tracks the next scheduled alarm time as a ms-since-epoch
        // number (or null if no alarm). Surfacing it lets every dashboard
        // tab show the same countdown without local-clock drift / refresh
        // resetting it.
        this.state.storage.getAlarm(),
        db.getGameStateValue("turn_order"),
        db.getGameStateValue("turn_index"),
        db.getGameStateValue("game_started_at"),
        db.getGameStateValue("lobby_opened_at"),
        db.getGameStateValue("lobby_opened_by"),
      ]);

      // While a tick is processing (LLM + Stellar work, ~20-28s) the storage
      // alarm is null because it hasn't been rescheduled yet. Surface a
      // tickInFlight flag so the dashboard can render "Working…" instead of
      // a countdown stuck at 0:00. nextAlarmAt is still set to the wall-clock
      // target so when the in-flight tick completes the countdown picks up
      // accurately for the next interval.
      let nextAlarmAt = storageAlarm;
      const tickInFlight = (storageAlarm == null) && status === "running";
      if ((nextAlarmAt == null || nextAlarmAt <= Date.now()) && status === "running" && gameStartedAtRaw) {
        const startedAt = parseInt(gameStartedAtRaw, 10);
        const interval = parseInt(this.env.TICK_INTERVAL_MS, 10);
        nextAlarmAt = startedAt + tick * interval;
      }

      const agentsWithBalances = await Promise.all(
        agents.map(async (a) => ({
          id: a.id,
          name: a.name,
          title: a.title,
          prestige: a.prestige,
          balance: await stellar.getAssetBalance(a.publicKey),
          statusEffects: a.statusEffects,
          allies: a.allies,
          claimedByName: a.claimedByName ?? null,
          explorerUrl: stellar.getExplorerAccountUrl(a.publicKey),
        }))
      );

      // "Up Next": the IDs (and resolved names) of the agents who will
      // act on the next alarm fire. Read directly from the turn-order
      // queue stored in game_state. Wrap idx to 0 if it's already past
      // the end (between cycles, before pickActiveAgentsForRoundRobin
      // wraps it on the next alarm fire) so the dashboard always shows
      // the next pair instead of "computing the next pair…".
      let nextAgents: Array<{ id: string; name: string }> = [];
      // Full turn order — 10 IDs in the order they act each cycle. Used by
      // the dashboard's inline Cycle Order banner so audience + coaches can
      // anticipate when their manager's turn is.
      let turnOrder: Array<{ id: string; name: string }> = [];
      if (turnOrderRaw && turnIndexRaw) {
        try {
          const order: string[] = JSON.parse(turnOrderRaw);
          turnOrder = order
            .map((id) => agents.find((a) => a.id === id))
            .filter((a): a is NonNullable<typeof a> => !!a)
            .map((a) => ({ id: a.id, name: a.name }));
          let idx = parseInt(turnIndexRaw, 10);
          if (order.length > 0 && idx >= order.length) idx = 0;
          const ids = order.slice(idx, idx + 5);
          // If we still don't have 5 names (idx near the end of order),
          // wrap to grab the rest from the top.
          if (ids.length < 5 && order.length >= 5) {
            ids.push(...order.slice(0, 5 - ids.length));
          }
          nextAgents = ids
            .map((id) => agents.find((a) => a.id === id))
            .filter((a): a is NonNullable<typeof a> => !!a)
            .map((a) => ({ id: a.id, name: a.name }));
        } catch { /* malformed state, leave empty */ }
      }

      return Response.json({
        status,
        tick,
        tickIntervalMs: parseInt(this.env.TICK_INTERVAL_MS, 10),
        maxTicks: parseInt(this.env.MAX_TICKS, 10),
        nextAlarmAt,
        tickInFlight,
        serverTime: Date.now(),
        agents: agentsWithBalances,
        nextAgents,
        turnOrder,
        recentEvents,
        ticker,
        stats: {
          totalTransactions: stats.total,
          totalAmountMoved: stats.amountMoved,
          avgSettlementTime: stats.avgSettlement,
        },
        lobbyOpenedAt: lobbyOpenedAtRaw ? parseInt(lobbyOpenedAtRaw, 10) : null,
        lobbyOpenedBy: lobbyOpenedByRaw ?? null,
        lobbyDurationMs: parseInt(this.env.LOBBY_DURATION_MS, 10),
      });
    }

    if (path === "/events") {
      return Response.json(await db.getRecentEvents(50));
    }

    if (path === "/ticker") {
      return Response.json(await db.getRecentTickerEntries(50));
    }

    return new Response("not found", { status: 404 });
  }

  // ----- Alarm-driven tick loop ---------------------------------------------

  async alarm(): Promise<void> {
    const db = new Db(this.env.DB);
    const status = await db.getGameStatus();

    // Post-game cleanup window. End-of-game schedules an alarm 60 min out
    // so the leaderboard stays visible + finale emails land. When it fires,
    // we wipe state and reopen the lobby for the next batch of claimers.
    if (status === "ended") {
      const cleanupAfterRaw = await db.getGameStateValue("cleanup_after_at");
      const cleanupAfter = cleanupAfterRaw ? parseInt(cleanupAfterRaw, 10) : null;
      if (cleanupAfter && Date.now() >= cleanupAfter) {
        console.log("[alarm] post-game cleanup window elapsed; resetting for next game.");
        try {
          await this.performReset({
            // Normalize on-chain DLBR back to 200 DLBR/agent before the next game.
            // Without this, post-game-1 balances (10-80 DLBR after a full game)
            // carry into game 2 and break the economy from tick 1.
            normalizeBalances: true,
            target: 200,
            broadcastNotice: "🔄 New game lobby open — first claim starts the next round.",
          });
        } catch (err) {
          console.error("[alarm] auto-reset failed:", err);
        }
      } else {
        console.log("[alarm] fired while ended; cleanup not yet due.");
      }
      return;
    }

    // First-claim lobby alarm. When a player makes the first claim of a
    // new round, we schedule an alarm for lobby_opened_at + LOBBY_DURATION_MS.
    // When it fires (with status still "setup"), kick off the game.
    if (status === "setup") {
      console.log("[alarm] lobby window elapsed; starting game.");
      try {
        await this.startGame(db);
      } catch (err) {
        console.error("[alarm] lobby-triggered startGame failed:", err);
      }
      return;
    }

    // Abandoned-game backstop. /admin/halt schedules this alarm; if the game
    // is still halted when it fires, wipe coach data and reopen the lobby.
    if (status === "halted") {
      const abandonRaw = await db.getGameStateValue("abandon_cleanup_at");
      const abandonAt = abandonRaw ? parseInt(abandonRaw, 10) : null;
      if (abandonAt && Date.now() >= abandonAt) {
        console.log("[alarm] halted game abandoned; resetting.");
        try {
          await this.performReset({
            normalizeBalances: true,
            target: 200,
            broadcastNotice: "🔄 New game lobby open — first claim starts the next round.",
          });
        } catch (err) {
          console.error("[alarm] abandoned-game reset failed:", err);
        }
      }
      return;
    }

    if (status !== "running") {
      // Unknown state between alarm scheduling and firing — drop.
      return;
    }

    const tick = await db.getCurrentTick();
    const maxTicks = parseInt(this.env.MAX_TICKS, 10);
    if (tick >= maxTicks) {
      await db.setGameStatus("ended");

      // Clear all per-game ephemeral state including password hashes. Each
      // new game starts fresh — claims and passwords get released together
      // (issue #2). Persona traits + on-chain balances are the only carryover.
      await this.clearPerGameState();

      // Adoption claims (claimed_by_name) are PRESERVED at end-of-game so
      // /admin/judge-directives can still attribute directives → coaches for
      // the post-game awards ceremony. They get cleared by the next explicit
      // /admin/reset, alongside action_logs and events. Same retention model
      // as the rest of the post-game record.

      // Emit a game_end event so live dashboards can show the winner overlay.
      // The agents list is sorted prestige DESC, so all[0] is the new VP.
      try {
        const all = await db.getAllAgents();
        if (all.length > 0) {
          const winner = all[0];
          const event: GameEvent = {
            id: crypto.randomUUID(),
            tick,
            timestamp: new Date(),
            type: "game_end",
            agentId: winner.id,
            description: `🏆 Q1 closed — ${winner.name} promoted to VP with ${winner.prestige} prestige.`,
            prestigeChange: 0,
          };
          await db.saveEvent(event);
          this.broadcast({ type: "game_event", data: event });
        }
      } catch (err) {
        console.error("[alarm] failed to emit game_end event:", err);
      }

      // Send finale emails. One per claimed coach. Failures are logged per
      // coach; never block the end-of-game transition.
      try {
        await this.sendFinaleEmails();
      } catch (err) {
        console.error("[alarm] finale email batch failed:", err);
      }

      // Schedule the post-game cleanup alarm. After 60 min the next alarm
      // will run performReset() and reopen the lobby for the next round.
      // Leaderboard + finale emails get their visibility window in between.
      const cleanupAt = await this.schedulePostGameCleanup(db, POST_GAME_CLEANUP_MS);
      console.log(`[alarm] game ended at tick ${tick}; cleanup scheduled at ${new Date(cleanupAt).toISOString()}`);
      return;
    }

    // Public-mode round-robin: each alarm fires for 5 agents' turns —
    // half the roster per tick — so 8-min ticks feel like a real news
    // beat instead of one-or-two agents being idle most of the day.
    const activeAgentIds = await this.pickActiveAgentsForRoundRobin(5);
    await this.runTick(activeAgentIds);

    // After the tick, refresh the gossip narrative every 5 ticks — wall-clock
    // cycle boundary, kept independent of agents-per-tick changes. Cheap
    // (one mini call), failure shouldn't break the tick loop.
    const newTick = await db.getCurrentTick();
    if (newTick > 0 && newTick % 5 === 0) {
      try {
        await this.runGossipPass(newTick);
      } catch (err) {
        console.error(`[gossip] refresh at tick ${newTick} failed:`, err);
      }
    }

    // Progress emails at the quarter marks of an 8-hour game. One email per
    // claimed coach. Failures are logged per-coach and don't break the tick.
    if (newTick === 15 || newTick === 30 || newTick === 45) {
      try {
        await this.sendProgressEmails(newTick);
      } catch (err) {
        console.error(`[email] progress batch at tick ${newTick} failed:`, err);
      }
    }

    // Reschedule the next alarm if we're still running.
    // Game-4 fix: target a fixed wall-clock cadence (gameStartedAt + tick * interval)
    // instead of "now + interval". The latter caused work-time drift — each tick's
    // LLM + Stellar settlement added ~20s to the gap, blowing 33min games to 60min.
    const stillRunning = (await db.getGameStatus()) === "running";
    if (stillRunning) {
      const interval = parseInt(this.env.TICK_INTERVAL_MS, 10);
      const startedAtRaw = await db.getGameStateValue("game_started_at");
      const startedAt = startedAtRaw ? parseInt(startedAtRaw, 10) : Date.now();
      // newTick = the tick we just finished. Next alarm fires for tick newTick+1,
      // which should land at startedAt + newTick*interval (so tick 1 fires near
      // startedAt+0, tick 2 near startedAt+interval, etc.).
      const targetTime = startedAt + newTick * interval;
      const delay = Math.max(targetTime - Date.now(), 1000);
      await this.state.storage.setAlarm(Date.now() + delay);
    }
  }

  private async runTick(activeAgentIds?: string[]): Promise<void> {
    if (this.tickInFlight) return;
    this.tickInFlight = true;
    try {
      const db = new Db(this.env.DB);
      const stellar = this.makeStellar();

      const mpp = new MppClient(async (entry: TickerEntry) => {
        // Persist + broadcast every ticker state transition.
        try {
          await db.saveTickerEntry(entry);
        } catch (err) {
          console.error(`[ticker] persist failed for ${entry.id}:`, err);
        }
        this.broadcast({
          type: "ticker_update",
          data: {
            ...entry,
            explorerUrl: entry.txHash ? stellar.getExplorerTxUrl(entry.txHash) : undefined,
          },
        });
      });

      const llm: LlmDeps = {
        db,
        stellar,
        openaiBaseUrl: this.env.OPENAI_BASE_URL,
        openaiApiKey: this.env.OPENAI_API_KEY,
        cfAigToken: this.env.CF_AIG_TOKEN,
        unifiedBilling: this.env.AIG_UNIFIED_BILLING === "true",
      };

      const deps: TickDeps = {
        db,
        stellar,
        mpp,
        npcBase: this.env.NPC_BASE_URL,
        llm,
        rewards: {
          hrDeptSecret: this.env.HR_DEPT_SECRET,
          motivSpeakerSecret: this.env.MOTIVATIONAL_SPEAKER_SECRET,
        },
        randomEventsState: this.randomEventsState,
        emit: async (event: GameEvent) => {
          await db.saveEvent(event);
          this.broadcast({ type: "game_event", data: event });
        },
      };

      await processTick(deps, activeAgentIds);
    } catch (err) {
      console.error("[tick] FAILED:", err);
    } finally {
      this.tickInFlight = false;
    }
  }

  /**
   * Ensures the HR Department wallet has enough DLBR to cover salary +
   * bonus + expense_report payouts for a full game. Called on /admin/start.
   *
   * Threshold: 1500 DLBR. Top-up target: 5000 DLBR (covers worst case where
   * every cycle has a Quarterly Bonus tier-1 + 10 work salaries + a few
   * expense reports — comfortably 4-5x typical demand).
   *
   * Best-effort: logs and returns a status object on failure rather than
   * blocking the game start.
   */
  private async ensureHrFunded(): Promise<{
    skipped?: string;
    balanceBefore?: number;
    minted?: number;
    txHash?: string;
    error?: string;
  }> {
    if (!this.env.ASSET_ISSUER_SECRET) {
      console.warn("[hr-funding] ASSET_ISSUER_SECRET not configured; skipping replenish");
      return { skipped: "ASSET_ISSUER_SECRET not configured" };
    }
    const FLOOR = 1500;
    const TOPUP_TO = 5000;
    const stellar = this.makeStellar();
    try {
      const balance = await stellar.getAssetBalance(this.env.HR_DEPT_ADDRESS);
      if (balance >= FLOOR) {
        return { balanceBefore: balance, minted: 0 };
      }
      const amount = Math.round((TOPUP_TO - balance) * 100) / 100;
      const txHash = await stellar.sendAsset(this.env.ASSET_ISSUER_SECRET, this.env.HR_DEPT_ADDRESS, amount);
      console.log(`[hr-funding] minted ${amount} DLBR → HR Dept (was ${balance.toFixed(2)}, now ~${TOPUP_TO})`);
      return { balanceBefore: balance, minted: amount, txHash };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error("[hr-funding] replenish failed:", msg);
      return { error: msg };
    }
  }

  /**
   * Round-robin turn picker — 5 agents per tick by default. Each pair of
   * ticks (5 agents × 2 ticks = 10) covers a full roster pass; the random
   * events / status-decay "cycle" boundary is still every 5 ticks (= 2.5
   * roster passes), so wall-clock NPC pacing is unchanged. The randomized
   * permutation is stored in game_state as `turn_order` (JSON array) and
   * `turn_index`. When the index runs out, the same order wraps (no reshuffle).
   */
  private async pickActiveAgentsForRoundRobin(count: number = 5): Promise<string[]> {
    const db = new Db(this.env.DB);
    const orderRaw = await db.getGameStateValue("turn_order");
    const indexRaw = await db.getGameStateValue("turn_index");
    let order: string[] = orderRaw ? JSON.parse(orderRaw) : [];
    let index = indexRaw ? parseInt(indexRaw, 10) : 0;

    // Shuffle once per game (game-5 user feedback): predictable rhythm so
    // coaches know when their manager acts. Pairs are fixed for all 16
    // cycles — only shuffled if turn_order is empty (= start of game) or
    // someone reset state. Wrap-around at end of cycle keeps the order.
    if (order.length === 0) {
      const agents = await db.getAllAgents();
      order = agents.map((a) => a.id).sort(() => Math.random() - 0.5);
      index = 0;
      await db.setGameStateValue("turn_order", JSON.stringify(order));
    }

    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      if (index >= order.length) {
        // Wrap to the start of the same fixed order — no reshuffle.
        index = 0;
      }
      out.push(order[index]);
      index += 1;
    }
    await db.setGameStateValue("turn_index", String(index));
    return out;
  }

  /**
   * Pull "big moments" from the last 4 ticks and ask the gossip narrator to
   * summarize. Cached in game_state for /api/gossip.
   */
  private async runGossipPass(currentTick: number): Promise<void> {
    const db = new Db(this.env.DB);
    const tickStart = Math.max(0, currentTick - 4);

    const rows = await this.env.DB.prepare(
      `SELECT tick, description, prestige_change, type FROM events
       WHERE tick > ? AND tick <= ?
         AND (type = 'random_event'
              OR type LIKE 'alliance_%'
              OR ABS(COALESCE(prestige_change, 0)) >= 15)
       ORDER BY tick ASC, timestamp ASC`,
    ).bind(tickStart, currentTick).all<{ tick: number; description: string; prestige_change: number | null; type: string }>();

    const all = rows.results ?? [];
    if (all.length === 0) return;

    // Cap to top 12 by prestige magnitude (random/alliance events get a default
    // weight so they're not dropped), then re-sort chronologically for the LLM.
    const moments: GossipMoment[] = [...all]
      .sort((a, b) => Math.abs(b.prestige_change ?? 50) - Math.abs(a.prestige_change ?? 50))
      .slice(0, 12)
      .sort((a, b) => a.tick - b.tick)
      .map((r) => ({ tick: r.tick, description: r.description, prestigeChange: r.prestige_change }));

    const llm: LlmDeps = {
      db,
      stellar: this.makeStellar(),
      openaiBaseUrl: this.env.OPENAI_BASE_URL,
      openaiApiKey: this.env.OPENAI_API_KEY,
      cfAigToken: this.env.CF_AIG_TOKEN,
      unifiedBilling: this.env.AIG_UNIFIED_BILLING === "true",
    };

    const gossip = await generateGossip(llm, moments, currentTick);
    if (gossip) {
      await db.setGameStateValue("latest_gossip", gossip);
      await db.setGameStateValue("latest_gossip_tick", String(currentTick));
      await db.setGameStateValue("latest_gossip_at", new Date().toISOString());
    }
  }

  /**
   * Transition from "setup" → "running". Used by /admin/start (manual) and
   * by the lobby alarm (first-claim-starts-game). Tops up HR funding, pins
   * game_started_at for the wall-clock cadence, and schedules the first
   * tick alarm.
   */
  private async startGame(db: Db): Promise<{ hrFunding: unknown }> {
    const hrFunding = await this.ensureHrFunded();
    await db.setGameStatus("running");
    await db.setGameStateValue("game_started_at", String(Date.now()));
    // Clear the lobby marker so a future game's first claim re-opens a lobby.
    await this.env.DB.prepare("DELETE FROM game_state WHERE key = 'lobby_opened_at'").run();
    await this.state.storage.setAlarm(Date.now() + 100);
    return { hrFunding };
  }

  /**
   * Mid-game progress summary emails. Fires at ticks 15, 30, 45 (≈2, 4, 6
   * hours into an 8-hour game). One email per claimed coach. Failures are
   * logged per-coach; never break the tick loop.
   */
  private async sendProgressEmails(tick: number): Promise<void> {
    const emailBinding = this.env.EMAIL;
    if (!emailBinding) return; // email switched off
    const db = new Db(this.env.DB);
    const stellar = this.makeStellar();
    const all = await db.getAllAgents();
    const claimed = all.filter((a) => a.claimedBy);
    if (claimed.length === 0) return;

    const tickStart = Math.max(0, tick - 15);
    const cycleLabel =
      tick === 15 ? "Tick 15 — morning check-in"
      : tick === 30 ? "Tick 30 — mid-day"
      : tick === 45 ? "Tick 45 — late afternoon"
      : `Tick ${tick}`;

    for (const agent of claimed) {
      try {
        const balance = await stellar.getAssetBalance(agent.publicKey);
        const rank = all.findIndex((a) => a.id === agent.id) + 1;
        const actions = await db.getAgentActionLogs(agent.id, tickStart, tick);

        const prestigeStartRow = await this.env.DB
          .prepare(
            `SELECT COALESCE(SUM(prestige_change), 0) AS delta FROM action_logs WHERE agent_id = ? AND tick > ? AND tick <= ?`
          )
          .bind(agent.id, tickStart, tick)
          .first<{ delta: number }>();
        const prestigeStart = agent.prestige - (prestigeStartRow?.delta ?? 0);

        const budgetStart = balance;
        const inboundEvents: Array<{ tick: number; description: string }> = [];

        const notableQuotes = actions
          .filter((a) => a.reasoning && a.reasoning.length > 20)
          .slice(0, 3)
          .map((a) => a.reasoning as string);

        const tmpl = progressSummaryEmail({
          agent,
          balance,
          rank,
          total: all.length,
          claimerName: agent.claimedByName ?? "MegaCorp Stakeholder",
          cycle: tick,
          cycleLabel,
          actions: actions.map((a) => ({
            tick: a.tick,
            action_type: a.action_type,
            outcome: a.outcome ?? "",
            reasoning: a.reasoning ?? null,
            prestige_change: a.prestige_change ?? null,
          })),
          inboundEvents,
          prestigeStart,
          budgetStart,
          notableQuotes,
        });
        await sendEmail(emailBinding, { ...tmpl, to: agent.claimedBy! });
      } catch (err) {
        console.error(`[email] progress summary for ${agent.name} failed:`, err);
      }
    }
  }

  /**
   * End-of-game finale emails. One per claimed coach with rank, final
   * balance, total paid actions, and a "you won / you didn't" framing.
   */
  private async sendFinaleEmails(): Promise<void> {
    const emailBinding = this.env.EMAIL;
    if (!emailBinding) return; // email switched off
    const db = new Db(this.env.DB);
    const stellar = this.makeStellar();
    const all = await db.getAllAgents();
    const claimed = all.filter((a) => a.claimedBy);
    if (claimed.length === 0) return;

    const winner = all[0]; // sorted prestige DESC by getAllAgents

    for (const agent of claimed) {
      try {
        const balance = await stellar.getAssetBalance(agent.publicKey);
        const finalRank = all.findIndex((a) => a.id === agent.id) + 1;
        const allActions = await db.getRecentActionLogsForAgent(agent.id, 50);
        const totalPaidActions = allActions.filter((a) => a.tx_hash).length;
        const notableQuotes = allActions
          .filter((a) => a.reasoning && a.reasoning.length > 20)
          .slice(0, 5)
          .map((a) => a.reasoning as string);

        const tmpl = finaleEmail({
          agent,
          balance,
          finalRank,
          total: all.length,
          claimerName: agent.claimedByName ?? "MegaCorp Stakeholder",
          winnerName: winner.name,
          isWinner: agent.id === winner.id,
          notableQuotes,
          totalPaidActions,
        });
        await sendEmail(emailBinding, { ...tmpl, to: agent.claimedBy! });
      } catch (err) {
        console.error(`[email] finale for ${agent.name} failed:`, err);
      }
    }
  }

  /**
   * Drop per-game secrets and live directives the moment a game ends:
   * password hashes, current directives, one-shot flags, turn order.
   * Names, emails and directive history go in the later full wipe.
   */
  private async clearPerGameState(): Promise<void> {
    try {
      await this.env.DB.prepare(`
        DELETE FROM game_state WHERE
          key LIKE 'directive_%' OR
          key LIKE 'hail_mary_used_%' OR
          key LIKE 'boomerang_used_%' OR
          key LIKE 'pulse_survey_used_%' OR
          key LIKE 'join_meeting_count_%' OR
          key LIKE 'take_credit_count_%' OR
          key LIKE 'password_%' OR
          key IN ('turn_order', 'turn_index', 'abandon_cleanup_at')
      `).run();
    } catch (err) {
      console.error("[end] failed to clear per-game state:", err);
    }
  }

  /** Schedule the full post-game wipe (performReset) `delayMs` from now. */
  private async schedulePostGameCleanup(db: Db, delayMs: number): Promise<number> {
    const cleanupAt = Date.now() + delayMs;
    await db.setGameStateValue("cleanup_after_at", String(cleanupAt));
    await this.state.storage.setAlarm(cleanupAt);
    return cleanupAt;
  }

  /**
   * Full reset of the game state. Used by /admin/reset (HTTP) and by the
   * post-game cleanup alarm. Wipes all dynamic D1 tables, resets agent
   * stats, optionally wipes claims, optionally normalizes on-chain DLBR
   * balances. Status leaves at "setup", tick at 0.
   */
  private async performReset(opts: {
    normalizeBalances: boolean;
    target?: number;
    broadcastNotice?: string;
  }): Promise<{ burns: number; mints: number; failures: number } | null> {
    const D = this.env.DB;
    const db = new Db(D);

    await this.state.storage.deleteAlarm();

    // Drain any in-flight tick before wiping. Otherwise the still-running
    // processTick keeps writing events to D1 *after* DELETE FROM events runs,
    // leaving zombie rows from the previous game (saw 2 events from tick 12
    // survive a reset because the last tick was mid-flight). 30s upper bound
    // is generous — a tick rarely exceeds 20s even with LLM + NPC + Stellar.
    const drainStart = Date.now();
    while (this.tickInFlight && Date.now() - drainStart < 30000) {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    if (this.tickInFlight) {
      console.warn("[reset] in-flight tick did not drain within 30s; proceeding anyway");
    }

    await D.prepare("DELETE FROM events").run();
    await D.prepare("DELETE FROM ticker").run();
    await D.prepare("DELETE FROM action_logs").run();
    await D.prepare("DELETE FROM leaked_emails").run();
    // Drop ALL game_state including password_* hashes (issue #2). The retreat
    // is a single-session event — releasing a slot for the next game means
    // releasing both the claim and its password together. Otherwise we'd end
    // up with stale auth state vs. an open claim slot.
    await D.prepare("DELETE FROM game_state").run();

    // Clear claims so the next game's intro page shows everyone available.
    await D.prepare(
      `UPDATE agents SET prestige = 0, status_effects = '[]', allies = '[]', pending_alliance = NULL, claimed_by = NULL, claimed_by_name = NULL`
    ).run();

    // Flip to a clean, playable "setup" state BEFORE the slow on-chain
    // normalize. Ordering matters: normalize does ~15s+ of Stellar work (two
    // passes with a 7s ledger-close sleep + per-account retries) and can fail
    // or be killed mid-invocation. If the status flip came *after* it — as it
    // used to — a failed normalize left the game stuck in "ended" forever with
    // no alarm and no retry (this is the auto-reset-didn't-fire bug). Doing it
    // first guarantees the worst case is "setup with slightly-uneven balances"
    // (self-corrects next game / manual /admin/reset?normalize=true) instead of
    // a hung game.
    await db.setGameStatus("setup");
    await db.setCurrentTick(0);
    // In-memory state lives on the DO instance, not D1. Reset explicitly so
    // one-shot triggeredOnce flags fire again next run.
    this.randomEventsState = createRandomEventsState();
    this.tickInFlight = false;

    let normResult: { burns: number; mints: number; failures: number } | null = null;
    if (opts.normalizeBalances) {
      if (!this.env.ASSET_ISSUER_SECRET) {
        console.warn("[reset] normalizeBalances requested but ASSET_ISSUER_SECRET not configured");
      } else {
        const target = opts.target ?? 200;
        const stellar = this.makeStellar();
        const agents = await db.getAllAgents();
        let burns = 0, mints = 0, failures = 0;

        // One pass = snapshot Horizon, burn what's over, mint what's under.
        // We run TWO passes because the first snapshot can be stale: if a
        // tick was just in flight, Stellar settles ~5s after submission, so
        // a balance read taken too soon misses the in-flight payments and
        // we under-correct. Pass 2 cleans up any residual drift, plus any
        // CF edge-cached Horizon responses that lagged the first pass.
        const runPass = async () => {
          const snapshot = await Promise.all(
            agents.map(async (a) => ({ agent: a, balance: await stellar.getAssetBalance(a.publicKey) }))
          );
          // Burns: parallel (different source accounts).
          await Promise.all(
            snapshot
              .filter((e) => target - e.balance < -0.01)
              .map(async (e) => {
                const amount = Math.round((e.balance - target) * 100) / 100;
                try {
                  await stellar.burn(e.agent.secretKey, amount);
                  burns++;
                } catch (err) {
                  console.error(`[reset] burn failed for ${e.agent.name}:`, err);
                  failures++;
                }
              })
          );
          // Mints: sequential (single source = issuer; sequence number).
          for (const e of snapshot) {
            const amount = Math.round((target - e.balance) * 100) / 100;
            if (amount <= 0.01) continue;
            try {
              await stellar.sendAsset(this.env.ASSET_ISSUER_SECRET, e.agent.publicKey, amount);
              mints++;
            } catch (err) {
              console.error(`[reset] mint failed for ${e.agent.name}:`, err);
              failures++;
            }
          }
        };

        await runPass();
        // Sleep long enough for testnet ledger close (~5–6s) so pass 2 sees
        // pass 1's transactions, plus any settlements still landing from the
        // pre-reset tick.
        await new Promise((resolve) => setTimeout(resolve, 7000));
        await runPass();

        normResult = { burns, mints, failures };
      }
    }

    if (opts.broadcastNotice) {
      this.broadcast({
        type: "game_event",
        data: {
          id: crypto.randomUUID(),
          tick: 0,
          timestamp: new Date().toISOString(),
          type: "game_resumed",
          description: opts.broadcastNotice,
        },
      });
    }

    return normResult;
  }

  private makeStellar(): Stellar {
    return new Stellar({
      network: this.env.STELLAR_NETWORK,
      horizonUrl: this.env.HORIZON_URL,
      assetCode: this.env.ASSET_CODE,
      assetIssuer: this.env.ASSET_ISSUER,
    });
  }
}

// CORS helpers. The display is hosted on a different origin (Cloudflare
// Pages), so the browser needs explicit cross-origin permission for the
// /api/* and /health surfaces. Wildcard is fine: the data is public-read
// and admin endpoints stay restricted by Bearer auth.
function corsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
  };
}

function withCors(res: Response): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/**
 * Build the LLM prompt for the post-game coach awards. Returns a JSON
 * structure the /awards.html page renders. Categories chosen so multiple
 * coaches get a moment in the spotlight rather than one all-night winner.
 */
function buildJudgePrompt(
  coaches: Array<{
    coachName: string;
    agentId: string;
    agentName: string;
    directives: Array<{ text: string; firstTick: number; persistedTicks: number }>;
  }>
): string {
  const corpus = coaches.map((c) => {
    const lines = c.directives.map(
      (d) => `  - tick ${d.firstTick}, persisted ${d.persistedTicks} action(s): "${d.text.replace(/"/g, '\\"')}"`
    );
    return `Coach: ${c.coachName}\nManager: ${c.agentName}\nDirectives:\n${lines.join("\n")}`;
  }).join("\n\n---\n\n");

  return `You are judging a 25-minute corporate-satire game where each human coach whispered "life-coach" directives to one AI middle-manager who acted on them (or didn't) over 60 ticks. Below are every distinct directive each coach wrote, in order. Pick winners for these four awards:

1. **most_entertaining_coach** — best overall body of work, the coach whose directives were funniest / spiciest / most fun for the audience to read on the big screen
2. **most_committed_to_character** — the coach who steered their manager into the most in-character corporate-satire mayhem (sabotage chains, alliance betrayals, dramatic falls)
3. **best_single_directive** — one specific directive, regardless of coach, that stands alone as a great line
4. **most_chaotic** — the coach who wrote directives that were the most unhinged or cursed (in a fun way)

For each award return:
- coachName: exact match from the input
- agentName: their AI manager's name
- winningDirective: the verbatim directive that earned it (for category 3, the standalone line; for the others, the single directive most representative of why they won)
- citation: 1-2 sentences of judge commentary, in the voice of an awards-show host. Reference specifics from the directive — make it feel earned, not generic.

Respond as a single JSON object with this exact shape, no prose, no fences:

{
  "most_entertaining_coach": { "coachName": "...", "agentName": "...", "winningDirective": "...", "citation": "..." },
  "most_committed_to_character": { "coachName": "...", "agentName": "...", "winningDirective": "...", "citation": "..." },
  "best_single_directive": { "coachName": "...", "agentName": "...", "winningDirective": "...", "citation": "..." },
  "most_chaotic": { "coachName": "...", "agentName": "...", "winningDirective": "...", "citation": "..." }
}

Same coach can win multiple categories ONLY if their work is genuinely the best in each — don't force it. If only one or two coaches have meaningful submissions, leave the lower-tier categories with citation "Insufficient material — no winner this category" and empty strings elsewhere.

THE COACHES AND THEIR DIRECTIVES:

${corpus}`;
}
