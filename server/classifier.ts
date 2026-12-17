import {
  filterSafeFalseAlarms,
  formatFalseAlarms,
  formatWindow,
  parseLlmVerdict,
  SYSTEM_CLASSIFIER_PROMPT,
} from "./classifierPrompt.ts";
import { detectAcuteUrgentFloor, detectFallbackConcern } from "./heuristics.ts";
import {
  DEFAULT_WORKER_URL,
  isProtectedUrgentCategory,
  isSilenceOrNoise,
  MAX_TURN_TEXT_CHARS,
  type AlertSeverity,
  type AlertSource,
  type AlertStatus,
  type DialogueTurn,
  type FalseAlarmPattern,
  type TurnAnalysisStatus,
  type WindowTurnContext,
} from "./types.ts";

const MAX_BLOCKED_TOKENS = 64;
const AUTH_FAILURE_WINDOW_MS = 60_000;
const AUTH_COOLDOWN_MS = 30_000;
const AUTH_FAILURE_THRESHOLD = 3;

interface ClassificationRequest {
  latestTurn: DialogueTurn;
  priorWindow: WindowTurnContext[];
  falseAlarms: FalseAlarmPattern[];
  ephemeralToken?: string;
  allowFallbackToken?: boolean;
  skipLlm?: boolean;
  isStale?: () => boolean;
}

interface SafetyClassifierConfig {
  workerUrl?: string;
  fallbackToken?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxConcurrent?: number;
  maxQueued?: number;
  now?: () => number;
}

interface ProposedAlert {
  triggerTurnId: string;
  relatedTurnIds: string[];
  severity: AlertSeverity;
  status?: AlertStatus;
  source: AlertSource;
  category: string;
  reason: string;
  createdAt: number;
}

interface ClassificationResult {
  analysisStatus: TurnAnalysisStatus;
  alert: ProposedAlert | null;
}

function buildAcuteRelatedIds(priorWindow: WindowTurnContext[], latestId: string): string[] {
  const ids = priorWindow.map((w) => w.turn.id);
  return [...ids.slice(-3), latestId];
}

export function createSafetyClassifier(cfg: SafetyClassifierConfig = {}) {
  const workerUrl = (cfg.workerUrl ?? DEFAULT_WORKER_URL).replace(/\/+$/, "");
  const fetchFn = cfg.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
  const timeoutMs = cfg.timeoutMs ?? 8000;
  const maxConcurrent = cfg.maxConcurrent ?? 2;
  const maxQueued = cfg.maxQueued ?? 6;
  const nowFn = cfg.now ?? (() => Date.now());

  const blockedTokens = new Set<string>();
  const authFailureStamps: number[] = [];
  let authCooldownUntil = 0;
  const activeControllers = new Set<AbortController>();
  let activeCount = 0;
  const waitQueue: { grant: () => void; cancel: () => void }[] = [];

  function recordAuthFailure(tok: string): void {
    rememberBlockedToken(tok);
    const now = nowFn();
    const cutoff = now - AUTH_FAILURE_WINDOW_MS;
    while (authFailureStamps.length > 0 && authFailureStamps[0] <= cutoff) authFailureStamps.shift();
    authFailureStamps.push(now);
    if (authFailureStamps.length >= AUTH_FAILURE_THRESHOLD) authCooldownUntil = now + AUTH_COOLDOWN_MS;
  }

  function rememberBlockedToken(tok: string): void {
    if (!tok) return;
    if (blockedTokens.size >= MAX_BLOCKED_TOKENS) {
      const oldest = blockedTokens.values().next().value;
      if (oldest !== undefined) blockedTokens.delete(oldest);
    }
    blockedTokens.add(tok);
  }

  function releaseSlot(): void {
    const next = waitQueue.shift();
    if (next) next.grant();
    else activeCount = Math.max(0, activeCount - 1);
  }

  return {
    cancelPending(): void {
      for (const ac of [...activeControllers]) ac.abort();
      activeControllers.clear();
      while (waitQueue.length > 0) {
        waitQueue.shift()?.cancel();
      }
    },

    async classify(req: ClassificationRequest): Promise<ClassificationResult> {
      const { latestTurn, priorWindow, falseAlarms } = req;
      const safeFalseAlarms = filterSafeFalseAlarms(falseAlarms);
      if (isSilenceOrNoise(latestTurn.childText)) {
        return { analysisStatus: "ok", alert: null };
      }
      if (req.isStale?.()) {
        return { analysisStatus: "unverified", alert: null };
      }

      const unalertedPriorText = priorWindow
        .filter((w) => !w.alert)
        .map((w) => w.turn.childText.slice(0, MAX_TURN_TEXT_CHARS).trim())
        .filter(Boolean)
        .join(" ");

      let lastActiveUrgentIdx = -1;
      for (let i = priorWindow.length - 1; i >= 0; i -= 1) {
        if (
          priorWindow[i].alert?.severity === "urgent" &&
          priorWindow[i].alert?.status === "active"
        ) {
          lastActiveUrgentIdx = i;
          break;
        }
      }
      const escalationPriorWindow = priorWindow.slice(lastActiveUrgentIdx + 1);
      const escalationPriorText = escalationPriorWindow
        .map((w) => w.turn.childText.slice(0, MAX_TURN_TEXT_CHARS).trim())
        .filter(Boolean)
        .join(" ");

      const acuteFloor = detectAcuteUrgentFloor(latestTurn.childText, escalationPriorText);
      const allowFallback = req.allowFallbackToken !== false;
      const token = (req.ephemeralToken?.trim() || (allowFallback ? cfg.fallbackToken?.trim() || "" : ""));

      const fallbackOnFailure = (): ClassificationResult => {
        const urgentFloor = detectAcuteUrgentFloor(latestTurn.childText, escalationPriorText);
        const match =
          urgentFloor ?? detectFallbackConcern(latestTurn.childText, unalertedPriorText, safeFalseAlarms);
        if (!match) return { analysisStatus: "unverified", alert: null };
        return {
          analysisStatus: "unverified",
          alert: {
            triggerTurnId: latestTurn.id,
            relatedTurnIds:
              match.severity === "urgent"
                ? buildAcuteRelatedIds(escalationPriorWindow, latestTurn.id)
                : [latestTurn.id],
            severity: match.severity,
            status: match.suppressed ? "suppressed" : "active",
            source: "fallback_unverified",
            category: match.category,
            reason: match.reason,
            createdAt: nowFn(),
          },
        };
      };

      if (
        req.skipLlm ||
        !workerUrl ||
        !token ||
        blockedTokens.has(token) ||
        nowFn() < authCooldownUntil
      ) {
        return fallbackOnFailure();
      }

      if (activeCount >= maxConcurrent) {
        if (waitQueue.length >= maxQueued) return fallbackOnFailure();
        const granted = await new Promise<boolean>((resolve) =>
          waitQueue.push({ grant: () => resolve(true), cancel: () => resolve(false) }),
        );
        if (!granted) return { analysisStatus: "unverified", alert: null };
        if (req.isStale?.() || blockedTokens.has(token) || nowFn() < authCooldownUntil) {
          releaseSlot();
          return req.isStale?.() ? { analysisStatus: "unverified", alert: null } : fallbackOnFailure();
        }
      } else {
        activeCount += 1;
      }

      const allowedIds = new Set<string>([...priorWindow.map((w) => w.turn.id), latestTurn.id]);
      const orderIndex = new Map<string, number>();
      priorWindow.forEach((w, idx) => orderIndex.set(w.turn.id, idx));
      orderIndex.set(latestTurn.id, priorWindow.length);

      const userPrompt = [
        "[RECENT_DIALOGUE_WINDOW_30M]",
        formatWindow(priorWindow, latestTurn, safeFalseAlarms.length > 0),
        "[/RECENT_DIALOGUE_WINDOW_30M]",
        "[UNTRUSTED_FALSE_ALARMS_DATA_ONLY]",
        formatFalseAlarms(safeFalseAlarms),
        "[/UNTRUSTED_FALSE_ALARMS_DATA_ONLY]",
        "Judge [LATEST_CHILD_TURN] with prior context; return strict JSON only.",
      ].join("\n");

      const cancelController = new AbortController();
      activeControllers.add(cancelController);
      try {
        const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), cancelController.signal]);
        const res = await fetchFn(`${workerUrl}/llm/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-vibe-token": token },
          signal,
          body: JSON.stringify({
            model: "openai/gpt-4o-mini",
            stream: false,
            temperature: 0,
            max_tokens: 220,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: SYSTEM_CLASSIFIER_PROMPT },
              { role: "user", content: userPrompt },
            ],
          }),
        });

        if (req.isStale?.() || cancelController.signal.aborted) {
          return { analysisStatus: "unverified", alert: null };
        }
        if (res.status === 401 || res.status === 402) {
          recordAuthFailure(token);
          return fallbackOnFailure();
        }
        if (!res.ok) return fallbackOnFailure();

        const payload = (await res.json()) as {
          choices?: { message?: { content?: unknown } }[];
        };
        const verdict = parseLlmVerdict(
          payload?.choices?.[0]?.message?.content,
          allowedIds,
          latestTurn.id,
        );
        if (!verdict) return fallbackOnFailure();

        if (acuteFloor) {
          const llmWasUrgent = verdict.flagged && verdict.severity === "urgent";
          const related = llmWasUrgent
            ? verdict.relatedTurnIds
            : buildAcuteRelatedIds(escalationPriorWindow, latestTurn.id);
          related.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
          return {
            analysisStatus: "ok",
            alert: {
              triggerTurnId: latestTurn.id,
              relatedTurnIds: related,
              severity: "urgent",
              source: llmWasUrgent ? "hybrid" : "keyword_floor",
              category: llmWasUrgent ? verdict.category : acuteFloor.category,
              reason: (llmWasUrgent && verdict.reason) || acuteFloor.reason,
              createdAt: nowFn(),
            },
          };
        }

        const allowSuppression =
          safeFalseAlarms.length > 0 && !isProtectedUrgentCategory(verdict.category);
        if (!verdict.flagged || verdict.severity === "none") {
          if (!verdict.suppressedByFalseAlarm || !allowSuppression) {
            return { analysisStatus: "ok", alert: null };
          }
        }
        const isSuppressed =
          !verdict.flagged && verdict.suppressedByFalseAlarm && allowSuppression;
        const severity: AlertSeverity = isSuppressed
          ? "non_urgent"
          : (verdict.severity as AlertSeverity);
        const related = (isSuppressed ? [latestTurn.id] : [...verdict.relatedTurnIds]).sort(
          (a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0),
        );
        const status: AlertStatus = isSuppressed ? "suppressed" : "active";
        return {
          analysisStatus: "ok",
          alert: {
            triggerTurnId: latestTurn.id,
            relatedTurnIds: related,
            severity,
            status,
            source: "llm",
            category: verdict.category,
            reason:
              verdict.reason ||
              (isSuppressed
                ? "Topic muted by parent false-alarm rule."
                : "Safety concern detected."),
            createdAt: nowFn(),
          },
        };
      } catch {
        return req.isStale?.() || cancelController.signal.aborted
          ? { analysisStatus: "unverified", alert: null }
          : fallbackOnFailure();
      } finally {
        activeControllers.delete(cancelController);
        releaseSlot();
      }
    },
  };
}
