// Viewer davranis eventlerini oturum bilgisiyle toplar ve API'ye guvenli bicimde iletir.

const SESSION_KEY = "splat_viewer_session_id";
const createId = () => window.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;

export function createSessionId() {
  const existing = window.sessionStorage.getItem(SESSION_KEY);
  if (existing) return existing;
  const sessionId = createId();
  window.sessionStorage.setItem(SESSION_KEY, sessionId);
  return sessionId;
}

export const createVisitId = createId;

export function createAcquisitionContext(searchParams = new URLSearchParams(location.search)) {
  const source = cleanAcquisitionValue(searchParams.get("utm_source"));
  const medium = cleanAcquisitionValue(searchParams.get("utm_medium"));
  const campaign = cleanAcquisitionValue(searchParams.get("utm_campaign"));
  if (source || medium || campaign) {
    return { kind: "campaign", source: source || "unspecified", medium, campaign };
  }

  try {
    const referrerHost = new URL(document.referrer).hostname.toLowerCase();
    if (referrerHost && referrerHost !== location.hostname.toLowerCase()) {
      return { kind: "referral", source: referrerHost };
    }
  } catch {
    // Missing or invalid referrers are direct traffic.
  }

  return { kind: "direct", source: "direct" };
}

function cleanAcquisitionValue(value) {
  return String(value || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().replace(/\s+/g, " ").slice(0, 80);
}

export function createAnalytics({ slug, sessionId, visitId, audit = false }) {
  const startedAt = performance.now();
  let heartbeatTimer;
  let lastInteractionAt = 0;

  function send(type, payload = {}, options = {}) {
    const body = JSON.stringify({
      slug,
      sessionId,
      visitId,
      type,
      payload,
      clientTime: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - startedAt),
      audit
    });

    if (options.beacon && navigator.sendBeacon) {
      navigator.sendBeacon("/api/events", new Blob([body], { type: "application/json" }));
      return;
    }

    return fetch("/api/events", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: options.keepalive === true
    }).catch(() => undefined);
  }

  function interaction(type, payload = {}) {
    const now = performance.now();
    if (now - lastInteractionAt < 900) return;
    lastInteractionAt = now;
    send(type, payload);
  }

  function stopHeartbeat() {
    if (!heartbeatTimer) return;
    window.clearInterval(heartbeatTimer);
    heartbeatTimer = undefined;
  }

  function startHeartbeat() {
    stopHeartbeat();
    heartbeatTimer = window.setInterval(() => {
      send("heartbeat", { visible: document.visibilityState === "visible" });
    }, 15000);
  }

  function dispose() {
    stopHeartbeat();
    send("view_end", { visible: document.visibilityState === "visible" }, { beacon: true, keepalive: true });
  }

  return { send, interaction, startHeartbeat, dispose };
}
