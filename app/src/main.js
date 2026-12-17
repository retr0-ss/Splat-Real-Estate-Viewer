// Admin paneli ile markali viewer sayfasinin ana UI, form ve etkilesim akislarini yonetir.

import {
  adminExportUrl,
  applyAnalyticsRetention,
  createAdminBackup,
  createAdminViewer,
  getAdminAuthStatus,
  getAdminSummary,
  getAdminSpatialHeatmap,
  getViewerConfig,
  loginAdmin,
  logoutAdmin,
  resetViewerAccess,
  restoreAdminBackup,
  updateAdminViewer,
  uploadLogoFile,
  uploadSplatFile,
  uploadSplatSource
} from "./api.js";
import { createAcquisitionContext, createAnalytics, createSessionId, createVisitId } from "./analytics.js";
import { mountViewer } from "./viewerAdapter.js";
import { createSpatialDwellTracker } from "./spatialHeatmap.js";
import { createHeatmapView, formatHeatmapDuration } from "./heatmapView.js";

const app = document.querySelector("#app");
const sessionId = createSessionId();
let adminCleanup = () => {};
let adminRenderSequence = 0;

if (location.pathname.startsWith("/admin")) {
  window.addEventListener("admin-auth-required", () => renderAdmin());
  window.addEventListener("beforeunload", () => adminCleanup(), { once: true });
  renderAdmin();
} else {
  renderViewer();
}

// Tokenli portfoy ayarlari alinir, viewer baslatilir ve analiz izleyicileri ancak sahne hazir oldugunda baglanir.
async function renderViewer() {
  const slug = getSlugFromPath();
  const visitId = createVisitId();
  app.innerHTML = viewerTemplate();

  const refs = {
    root: document.querySelector(".viewer-page"),
    stage: document.querySelector("[data-viewer-stage]"),
    title: document.querySelector("[data-title]"),
    meta: document.querySelector("[data-meta]"),
    price: document.querySelector("[data-price]"),
    description: document.querySelector("[data-description]"),
    agencyName: document.querySelector("[data-agency-name]"),
    agencyLogo: document.querySelector("[data-agency-logo]"),
    productName: document.querySelector("[data-product-name]"),
    status: document.querySelector("[data-status]"),
    infoPanel: document.querySelector("[data-info-panel]"),
    infoButton: document.querySelector("[data-action='toggle-info']"),
    contactOptions: document.querySelector("[data-contact-options]"),
    contactButton: document.querySelector("[data-action='contact']"),
    capturePanel: document.querySelector("[data-capture-panel]"),
    capturePointSelect: document.querySelector("[data-capture-point-select]"),
    captureName: document.querySelector("[data-capture-name]"),
    captureSave: document.querySelector("[data-action='save-camera-point']"),
    captureMessage: document.querySelector("[data-capture-message]"),
    heatmapPanel: document.querySelector("[data-heatmap-panel]"),
    heatmapModes: [...document.querySelectorAll("[data-heatmap-density]")],
    heatmapHotspots: document.querySelector("[data-heatmap-hotspots]"),
    heatmapSelect: document.querySelector("[data-heatmap-select]"),
    heatmapVisible: document.querySelector("[data-heatmap-visible]"),
    heatmapDuration: document.querySelector("[data-heatmap-duration]"),
    heatmapVisits: document.querySelector("[data-heatmap-visits]"),
    heatmapCells: document.querySelector("[data-heatmap-cells]"),
    heatmapStatus: document.querySelector("[data-heatmap-status]")
  };

  let analytics = null;
  let viewer = null;
  let disposeViewerActions = () => {};

  try {
    const viewerQuery = new URLSearchParams(location.search);
    const viewerToken = viewerQuery.get("t") || "";
    const isAdminPreview = viewerQuery.get("capture") === "1" || viewerQuery.get("preview") === "1";
    const { viewer: property } = await getViewerConfig(slug, sessionId, viewerToken);
    analytics = createAnalytics({ slug: property.slug, sessionId, visitId, audit: isAdminPreview });
    fillViewerUi(refs, property);
    const viewerMountStartedAt = performance.now();
    viewer = await mountViewer(refs.stage, property, analytics);
    await viewer?.ready;
    analytics.send("viewer_ready", {
      mode: property.viewer?.type || "fallback",
      durationMs: Math.round(performance.now() - viewerMountStartedAt),
      profile: viewer?.getRuntimeProfile?.() || {}
    });
    const actionCleanup = bindViewerActions(refs, property, viewer, analytics);
    setupCaptureMode(refs, property, viewer, analytics);
    analytics.send("view_start", {
      path: location.pathname,
      acquisition: createAcquisitionContext(viewerQuery),
      viewport: {
        width: window.innerWidth,
        height: window.innerHeight,
        dpr: window.devicePixelRatio || 1
      }
    });
    analytics.startHeartbeat();
    const spatialTracker = createSpatialDwellTracker({
      viewer,
      analytics,
      enabled: !isAdminPreview && viewerQuery.get("analyticsHeatmap") !== "1"
    });
    const heatmapCleanup = await setupBehaviorHeatmap(refs, property, viewer, viewerQuery);
    disposeViewerActions = () => {
      heatmapCleanup();
      spatialTracker.dispose();
      actionCleanup();
    };
  } catch (error) {
    refs.status.textContent = error.message;
    refs.root.classList.add("is-error");
  }

  window.addEventListener("beforeunload", () => {
    disposeViewerActions();
    viewer?.dispose?.();
    analytics?.dispose?.();
  });
}

function getSlugFromPath() {
  const parts = location.pathname.split("/").filter(Boolean);
  if (parts[0] === "v" && parts[1]) return parts[1];
  return "demo-2plus1";
}

function fillViewerUi(refs, property) {
  const meta = [property.rooms, property.size, property.district].filter(Boolean).join(" / ");
  refs.title.textContent = property.title;
  refs.meta.textContent = meta;
  refs.price.textContent = property.priceLabel;
  refs.description.textContent = property.description;
  refs.agencyName.textContent = property.agency.name;
  refs.productName.textContent = property.productBrand.name;
  renderAgencyLogo(refs.agencyLogo, property.agency);
  refs.status.textContent = "3D portfoy";

  const contactOptions = createContactOptions(property);
  refs.contactOptions.replaceChildren(...contactOptions.map(createContactOptionElement));
  refs.contactOptions.hidden = true;
  refs.contactButton.textContent = contactOptions.length ? "Iletisim bilgilerini goruntule" : "Iletisim bilgisi yok";
  refs.contactButton.disabled = contactOptions.length === 0;
  refs.contactButton.setAttribute("aria-expanded", "false");

  const infoOpen = window.matchMedia("(min-width: 901px)").matches;
  refs.root.classList.toggle("is-info-open", infoOpen);
  refs.infoPanel.classList.toggle("is-open", infoOpen);
  refs.infoPanel.setAttribute("aria-hidden", String(!infoOpen));
  refs.infoButton?.setAttribute("aria-expanded", String(infoOpen));
  document.title = property.title + " | 3D Ev Viewer";
}

function renderAgencyLogo(target, agency = {}) {
  target.replaceChildren();
  target.classList.toggle("has-image", Boolean(agency.logoUrl));

  if (agency.logoUrl) {
    const image = document.createElement("img");
    image.src = agency.logoUrl;
    image.alt = `${agency.name || "Emlak firmasi"} logo`;
    target.append(image);
    return;
  }

  target.textContent = agency.shortName || "EV";
}

function createContactOptions(property) {
  const contact = property.contact || {};
  const options = [];

  if (contact.phone) {
    options.push({
      type: "phone",
      label: "Telefon",
      value: contact.phone,
      href: contact.href?.startsWith("https://wa.me/") ? contact.href : createPhoneContactHref(contact.phone, property.title)
    });
  }

  const email = contact.email || emailFromHref(contact.href);
  if (email) {
    options.push({
      type: "email",
      label: "E-mail",
      value: email,
      href: createEmailContactHref(email, property.title)
    });
  }

  return options.filter((option) => option.href);
}

function createContactOptionElement(option) {
  const link = document.createElement("a");
  link.className = "contact-option";
  link.href = option.href;
  link.dataset.contactChoice = option.type;

  const label = document.createElement("span");
  label.textContent = option.label;
  const value = document.createElement("strong");
  value.textContent = option.value;

  link.append(label, value);
  return link;
}

function createPhoneContactHref(phone, title) {
  const digits = normalizePhoneDigits(phone);
  if (digits.length >= 10) {
    const message = encodeURIComponent(`${title} portfoyu hakkinda bilgi almak istiyorum.`);
    return `https://wa.me/${digits}?text=${message}`;
  }

  const tel = String(phone || "").replace(/[^0-9+]/g, "");
  return tel ? `tel:${tel}` : "";
}

function normalizePhoneDigits(phone) {
  let digits = String(phone || "").replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("0") && digits.length === 11) digits = `90${digits.slice(1)}`;
  if (!digits.startsWith("90") && digits.length === 10) digits = `90${digits}`;
  return digits;
}

function emailFromHref(href = "") {
  const raw = String(href || "");
  if (!raw.startsWith("mailto:")) return "";
  return decodeURIComponent(raw.slice("mailto:".length).split("?")[0] || "").trim().toLowerCase();
}

function createEmailContactHref(email, title) {
  const subject = encodeURIComponent(`${title} portfoyu hakkinda bilgi`);
  return `mailto:${email}?subject=${subject}`;
}

function bindViewerActions(refs, property, viewer, analytics) {
  const setInfoPanelOpen = (open) => {
    refs.infoPanel.classList.toggle("is-open", open);
    refs.root.classList.toggle("is-info-open", open);
    refs.infoPanel.setAttribute("aria-hidden", String(!open));
    refs.infoButton?.setAttribute("aria-expanded", String(open));
    analytics.send("info_panel_toggle", { open });
  };

  const onInfoToggle = () => setInfoPanelOpen(!refs.infoPanel.classList.contains("is-open"));
  const onInfoClose = () => setInfoPanelOpen(false);
  refs.infoButton?.addEventListener("click", onInfoToggle);
  document.querySelector("[data-action='close-info']")?.addEventListener("click", onInfoClose);

  const onShare = async () => {
    const shareUrl = location.href;
    if (navigator.share) {
      await navigator.share({ title: property.title, url: shareUrl }).catch(() => {});
    } else {
      await copyTextToClipboard(shareUrl);
    }
    analytics.send("share_click");
  };
  document.querySelector("[data-action='share']")?.addEventListener("click", onShare);

  const onContactToggle = () => {
    const open = refs.contactOptions.hidden;
    refs.contactOptions.hidden = !open;
    refs.contactButton.setAttribute("aria-expanded", String(open));
    analytics.send("contact_options_toggle", { agency: property.agency.name, open });
  };
  refs.contactButton.addEventListener("click", onContactToggle);

  const onContactChoice = (event) => {
    const option = event.target.closest("[data-contact-choice]");
    if (!option) return;
    event.preventDefault();
    analytics.send("contact_click", {
      agency: property.agency.name,
      method: option.dataset.contactChoice
    });
    location.href = option.href;
  };
  refs.contactOptions.addEventListener("click", onContactChoice);

  const onVisibilityChange = () => {
    analytics.send("visibility_change", { state: document.visibilityState });
  };
  document.addEventListener("visibilitychange", onVisibilityChange);

  return () => {
    refs.infoButton?.removeEventListener("click", onInfoToggle);
    document.querySelector("[data-action='close-info']")?.removeEventListener("click", onInfoClose);
    document.querySelector("[data-action='share']")?.removeEventListener("click", onShare);
    refs.contactButton.removeEventListener("click", onContactToggle);
    refs.contactOptions.removeEventListener("click", onContactChoice);
    document.removeEventListener("visibilitychange", onVisibilityChange);
  };
}

function setupCaptureMode(refs, property, viewer, analytics) {
  const captureMode = new URLSearchParams(location.search).get("capture") === "1";
  if (!refs.capturePanel || !refs.capturePointSelect) return;

  refs.capturePanel.hidden = !captureMode;
  refs.root.classList.toggle("is-capture-mode", captureMode);
  if (!captureMode) return;

  const newPointValue = "__new__";
  const getPoints = () => (Array.isArray(property.navigationPoints) ? property.navigationPoints : []);

  const syncCaptureName = () => {
    const points = getPoints();
    const selectedPoint = points.find((point) => point.id === refs.capturePointSelect.value);
    refs.captureName.value = selectedPoint?.label || `Point ${points.length + 1}`;
  };

  const renderPointOptions = (selectedId) => {
    const points = getPoints();
    const options = points.map((point) => new Option(point.label || point.id, point.id));
    options.push(new Option("New point", newPointValue));
    refs.capturePointSelect.replaceChildren(...options);
    refs.capturePointSelect.value = points.some((point) => point.id === selectedId) ? selectedId : newPointValue;
    syncCaptureName();
  };

  const initialPoint = getPoints()[0];
  renderPointOptions(initialPoint?.id || newPointValue);
  refs.captureMessage.textContent = "Choose a point, move the camera, then save.";

  refs.capturePointSelect.addEventListener("change", syncCaptureName);

  refs.captureSave?.addEventListener("click", async () => {
    const cameraPoint = viewer.getCameraPoint?.();
    if (!cameraPoint?.position || !cameraPoint?.target) {
      refs.captureMessage.textContent = "This viewer cannot capture camera points yet.";
      return;
    }

    const existingPoints = getPoints();
    const selectedId = refs.capturePointSelect.value;
    const existingIndex = existingPoints.findIndex((point) => point.id === selectedId);
    if (existingIndex < 0 && existingPoints.length >= 40) {
      refs.captureMessage.textContent = "Maximum 40 points can be saved.";
      return;
    }

    const label = refs.captureName.value.trim() || `Point ${existingPoints.length + 1}`;
    const point = {
      id: existingIndex >= 0 ? existingPoints[existingIndex].id : `${makeClientSlug(label)}-${Date.now().toString(36)}`,
      label,
      position: cameraPoint.position,
      target: cameraPoint.target
    };
    const navigationPoints = existingIndex >= 0
      ? existingPoints.map((item, index) => (index === existingIndex ? point : item))
      : [...existingPoints, point];

    refs.captureSave.disabled = true;
    refs.captureMessage.textContent = existingIndex >= 0 ? "Updating point..." : "Saving point...";

    try {
      await updateAdminViewer(property.slug, { navigationPoints });
      property.navigationPoints = navigationPoints;
      viewer.setNavigationPoints?.(navigationPoints);
      const nextPoint = existingIndex >= 0 ? navigationPoints[existingIndex + 1] : null;
      renderPointOptions(nextPoint?.id || point.id);
      refs.captureMessage.textContent = nextPoint
        ? `Saved: ${label}. Next: ${nextPoint.label}`
        : `Saved: ${label}`;
      analytics.send("navigation_point_capture", {
        pointId: point.id,
        pointLabel: point.label,
        action: existingIndex >= 0 ? "update" : "create",
        mode: cameraPoint.mode
      });
    } catch (error) {
      refs.captureMessage.textContent = error.message;
    } finally {
      refs.captureSave.disabled = false;
    }
  });
}

// Isi haritasi yalnizca admin preview sorgusunda acilir; normal alici deneyiminde render edilmez.
async function setupBehaviorHeatmap(refs, property, viewer, searchParams) {
  if (searchParams.get("analyticsHeatmap") !== "1" || !refs.heatmapPanel) return () => {};

  refs.root.classList.add("is-behavior-heatmap");
  refs.heatmapPanel.hidden = false;
  const range = heatmapRangeFromQuery(searchParams);
  let report = null;
  let activeView = null;
  let densityMode = "focus";
  let requestSequence = 0;

  const applyView = () => {
    if (!report) return;
    activeView = createHeatmapView(report, densityMode);
    refs.heatmapCells.textContent = `${activeView.report.visibleCells} / ${report.coverageCells || 0}`;
    refs.heatmapStatus.textContent = activeView.status;
    renderHeatmapHotspots(refs.heatmapHotspots, activeView.hotspots);
    refs.heatmapModes.forEach((button) => {
      const selected = button.dataset.heatmapDensity === activeView.mode;
      button.classList.toggle("is-active", selected);
      button.setAttribute("aria-pressed", String(selected));
    });
    if (refs.heatmapVisible.checked) viewer.setBehaviorHeatmap?.(activeView.report);
    else viewer.clearBehaviorHeatmap?.();
  };

  const renderReport = (nextReport) => {
    report = nextReport;
    const selectedVisitId = nextReport.selection?.visitId || "";
    const options = [new Option(`Tum ziyaretler (${nextReport.visits.length})`, "")];
    nextReport.visits.forEach((visit, index) => {
      const date = formatDateTime(visit.startedAt);
      options.push(new Option(`Ziyaret ${nextReport.visits.length - index} / ${date} / ${formatHeatmapDuration(visit.durationMs)}`, visit.visitId));
    });
    refs.heatmapSelect.replaceChildren(...options);
    refs.heatmapSelect.value = selectedVisitId;
    refs.heatmapDuration.textContent = formatHeatmapDuration(nextReport.totalDurationMs);
    refs.heatmapVisits.textContent = String(nextReport.trackedVisits || 0);
    applyView();
  };

  const load = async (visitId = "") => {
    const sequence = ++requestSequence;
    refs.heatmapSelect.disabled = true;
    refs.heatmapStatus.textContent = "Isi haritasi yukleniyor";
    try {
      const nextReport = await getAdminSpatialHeatmap(property.slug, { visitId, range });
      if (sequence === requestSequence) renderReport(nextReport);
    } catch (error) {
      if (sequence === requestSequence) {
        report = null;
        activeView = null;
        viewer.clearBehaviorHeatmap?.();
        renderHeatmapHotspots(refs.heatmapHotspots, []);
        refs.heatmapStatus.textContent = error.message;
      }
    } finally {
      if (sequence === requestSequence) refs.heatmapSelect.disabled = false;
    }
  };

  const onSelectionChange = () => load(refs.heatmapSelect.value);
  const onVisibilityChange = () => {
    if (refs.heatmapVisible.checked && activeView) viewer.setBehaviorHeatmap?.(activeView.report);
    else viewer.clearBehaviorHeatmap?.();
  };
  const onModeChange = (event) => {
    densityMode = event.currentTarget.dataset.heatmapDensity || "focus";
    applyView();
  };
  const onHotspotClick = (event) => {
    const button = event.target.closest("[data-heatmap-focus]");
    const cell = activeView?.report.cells[Number(button?.dataset.heatmapFocus)];
    if (cell) viewer.focusBehaviorHeatmapCell?.(cell);
  };

  refs.heatmapSelect.addEventListener("change", onSelectionChange);
  refs.heatmapVisible.addEventListener("change", onVisibilityChange);
  refs.heatmapModes.forEach((button) => button.addEventListener("click", onModeChange));
  refs.heatmapHotspots.addEventListener("click", onHotspotClick);
  await load(searchParams.get("heatmapVisit") || "");

  return () => {
    requestSequence += 1;
    refs.heatmapSelect.removeEventListener("change", onSelectionChange);
    refs.heatmapVisible.removeEventListener("change", onVisibilityChange);
    refs.heatmapModes.forEach((button) => button.removeEventListener("click", onModeChange));
    refs.heatmapHotspots.removeEventListener("click", onHotspotClick);
    viewer.clearBehaviorHeatmap?.();
  };
}

function renderHeatmapHotspots(container, hotspots) {
  const rows = hotspots.map((hotspot) => {
    const item = document.createElement("li");
    const button = document.createElement("button");
    const rank = document.createElement("span");
    const copy = document.createElement("span");
    const title = document.createElement("strong");
    const detail = document.createElement("small");
    const share = document.createElement("strong");

    button.type = "button";
    button.dataset.heatmapFocus = String(hotspot.cellIndex);
    button.title = "Bu alana odaklan";
    rank.className = "heatmap-hotspot-rank";
    rank.textContent = String(hotspot.rank);
    copy.className = "heatmap-hotspot-copy";
    title.textContent = `Bolge ${hotspot.rank}`;
    detail.textContent = `${formatHeatmapDuration(hotspot.durationMs)} / ${hotspot.visits} ziyaret`;
    share.className = "heatmap-hotspot-share";
    share.textContent = `%${hotspot.sharePercent}`;
    copy.append(title, detail);
    button.append(rank, copy, share);
    item.appendChild(button);
    return item;
  });

  if (!rows.length) {
    const empty = document.createElement("li");
    empty.className = "heatmap-hotspot-empty";
    empty.textContent = "Bu secimde alan verisi yok";
    rows.push(empty);
  }
  container.replaceChildren(...rows);
}

function heatmapRangeFromQuery(searchParams) {
  const from = searchParams.get("heatmapFrom");
  const to = searchParams.get("heatmapTo");
  return from && to ? { from, to } : null;
}

function makeClientSlug(value) {
  const slug = String(value || "point")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || `point-${Date.now().toString().slice(-6)}`;
}

function viewerTemplate() {
  return `\n    <main class="viewer-page">
      <section class="viewer-stage" data-viewer-stage aria-label="3D ev viewer">
        <div class="viewer-loading">3D sahne yukleniyor</div>
      </section>
      <button type="button" class="viewer-info-toggle" data-action="toggle-info" aria-label="Daire bilgilerini ac" title="Daire bilgileri" aria-expanded="false">i</button>

      <aside class="info-panel" data-info-panel aria-hidden="true">
        <header class="property-panel-header">
          <div class="brand-pair" aria-label="Emlak firmasi">
            <div class="agency-mark" data-agency-logo>EV</div>
            <div>
              <strong data-agency-name>...</strong>
              <span data-product-name>3D Viewer</span>
            </div>
          </div>
          <button type="button" class="panel-close" data-action="close-info" aria-label="Bilgileri kapat" title="Bilgileri kapat">X</button>
        </header>

        <div class="property-panel-actions">
          <button type="button" class="share-button" data-action="share">Linki paylas</button>
        </div>

        <div class="property-panel-content">
          <p class="eyebrow" data-status>Hazirlaniyor</p>
          <h1 data-title>Ev yukleniyor</h1>
          <p class="meta-line" data-meta></p>
          <p class="price-line" data-price></p>
          <p class="description" data-description></p>
          <button type="button" class="contact-button" data-action="contact" aria-expanded="false">Iletisim bilgilerini goruntule</button>
          <div class="contact-options" data-contact-options hidden></div>
        </div>
      </aside>

      <section class="capture-panel" data-capture-panel hidden aria-label="Camera point capture">
        <p class="eyebrow">Point capture</p>
        <strong>Calibrate camera points</strong>
        <label>
          Point to update
          <select name="capturePoint" data-capture-point-select autocomplete="off"></select>
        </label>
        <label>
          Point name
          <input name="capturePointName" data-capture-name value="Point 1" autocomplete="off" />
        </label>
        <button type="button" data-action="save-camera-point">Save current point</button>
        <small data-capture-message>Move the camera, name the point, then save.</small>
      </section>
      <section class="behavior-heatmap-panel" data-heatmap-panel hidden aria-label="Davranis isi haritasi">
        <header class="heatmap-panel-header">
          <div>
            <p class="eyebrow">ANONIM ALAN ANALIZI</p>
            <strong>Alan yogunlugu</strong>
          </div>
          <a href="/admin" aria-label="Admin paneline don" title="Admin paneline don">X</a>
        </header>
        <div class="heatmap-view-controls">
          <label class="heatmap-selection">
            <span>Gorunum</span>
            <select name="heatmapVisit" data-heatmap-select autocomplete="off"></select>
          </label>
          <fieldset class="heatmap-density-filter">
            <legend>Yogunluk</legend>
            <div role="group" aria-label="Yogunluk filtresi">
              <button type="button" data-heatmap-density="all" aria-pressed="false">Tumu</button>
              <button type="button" data-heatmap-density="focus" aria-pressed="true" class="is-active">Odak</button>
              <button type="button" data-heatmap-density="high" aria-pressed="false">Yuksek</button>
            </div>
          </fieldset>
        </div>
        <div class="heatmap-metrics">
          <span><strong data-heatmap-duration>0 sn</strong><small>toplam sure</small></span>
          <span><strong data-heatmap-visits>0</strong><small>ziyaret</small></span>
          <span><strong data-heatmap-cells>0 / 0</strong><small>alan</small></span>
        </div>
        <section class="heatmap-hotspot-section" aria-labelledby="heatmap-hotspot-title">
          <header>
            <strong id="heatmap-hotspot-title">En cok zaman gecirilen alanlar</strong>
            <span>Sure payi</span>
          </header>
          <ol data-heatmap-hotspots></ol>
        </section>
        <div class="heatmap-layer-control">
          <label class="heatmap-switch">
            <input type="checkbox" data-heatmap-visible checked />
            <span aria-hidden="true"></span>
            <strong>Isi katmani</strong>
          </label>
          <div class="heatmap-legend" aria-label="Yogunluk: azdan coga"><span>Az</span><i></i><span>Cok</span></div>
        </div>
        <small data-heatmap-status aria-live="polite">Isi haritasi hazirlaniyor</small>
      </section>
    </main>
  `;
}

// Admin rotasi once oturum durumunu sorar; yetkisiz kullaniciya veri cekmeden giris ekrani gosterir.
async function renderAdmin() {
  const sequence = ++adminRenderSequence;
  adminCleanup();
  adminCleanup = () => {};
  app.innerHTML = adminLoadingTemplate();

  try {
    const auth = await getAdminAuthStatus();
    if (sequence !== adminRenderSequence) return;
    if (!auth.authenticated) {
      renderAdminLogin();
      return;
    }
    await renderAdminDashboard();
  } catch (error) {
    if (sequence === adminRenderSequence) renderAdminLogin(error.message);
  }
}

function renderAdminLogin(initialMessage = "") {
  app.innerHTML = `
    <main class="admin-login-page">
      <section class="admin-login-panel" aria-labelledby="admin-login-title">
        <p class="eyebrow">Yonetim erisimi</p>
        <h1 id="admin-login-title">Admin paneli</h1>
        <p class="admin-login-description">Portfoyleri, erisimleri ve analizleri yonetmek icin giris yap.</p>
        <form class="admin-login-form" data-admin-login-form>
          <label>
            Admin sifresi
            <input name="password" type="password" minlength="12" maxlength="256" autocomplete="current-password" required autofocus />
          </label>
          <button type="submit" class="admin-primary">Giris yap</button>
          <p class="admin-login-message" data-admin-login-message aria-live="polite">${escapeHtml(initialMessage)}</p>
        </form>
      </section>
    </main>
  `;

  const form = document.querySelector("[data-admin-login-form]");
  const message = document.querySelector("[data-admin-login-message]");
  const submit = form.querySelector("button[type='submit']");

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    submit.disabled = true;
    message.textContent = "Giris kontrol ediliyor";

    try {
      await loginAdmin(new FormData(form).get("password"));
      await renderAdmin();
    } catch (error) {
      const wait = error.retryAfterSeconds ? ` ${error.retryAfterSeconds} saniye sonra tekrar dene.` : "";
      message.textContent = `${error.message}${wait}`;
      form.elements.password.select();
    } finally {
      submit.disabled = false;
    }
  });
}

function adminLoadingTemplate() {
  return `
    <main class="admin-login-page">
      <section class="admin-login-panel admin-login-loading" aria-live="polite">
        <p class="eyebrow">Yonetim erisimi</p>
        <h1>Admin paneli</h1>
        <p class="admin-login-description">Oturum kontrol ediliyor</p>
      </section>
    </main>
  `;
}

async function renderAdminDashboard() {
  app.innerHTML = adminTemplate();

  const refs = {
    content: document.querySelector("[data-admin-content]"),
    createForm: document.querySelector("[data-create-form]"),
    logout: document.querySelector("[data-admin-logout]"),
    message: document.querySelector("[data-admin-message]")
  };

  let summary = null;
  let loadSequence = 0;
  const analyticsFilter = createAnalyticsFilterState();

  async function loadAdmin(message = "", options = {}) {
    const sequence = ++loadSequence;
    if (!options.silent) {
      refs.message.textContent = message || "Veriler yukleniyor";
    }
    const nextSummary = await getAdminSummary(analyticsRangeForFilter(analyticsFilter));
    if (sequence !== loadSequence) return;

    const expandedSlugs = [...refs.content.querySelectorAll("[data-detail-for]:not(.is-hidden)")]
      .map((detail) => detail.dataset.detailFor);
    summary = nextSummary;
    refs.content.replaceChildren(...createAdminSummary(summary, analyticsFilter));
    for (const slug of expandedSlugs) {
      refs.content.querySelector(`[data-detail-for="${cssEscape(slug)}"]`)?.classList.remove("is-hidden");
    }
    if (!options.silent) {
      refs.message.textContent = message || `Son guncelleme: ${formatDateTime(summary.generatedAt)}`;
    }
  }

  const summaryRefreshTimer = window.setInterval(() => {
    if (document.visibilityState !== "visible" || isAdminControlBusy(refs.content)) return;
    loadAdmin("", { silent: true }).catch((error) => {
      refs.message.textContent = error.message;
    });
  }, 5000);
  const closeLimitOnOutsideClick = (event) => {
    if (!event.target.closest("[data-limit-cell]")) closeLimitPopovers(refs.content);
  };
  document.addEventListener("click", closeLimitOnOutsideClick);
  adminCleanup = () => {
    window.clearInterval(summaryRefreshTimer);
    document.removeEventListener("click", closeLimitOnOutsideClick);
  };

  refs.logout.addEventListener("click", async () => {
    refs.logout.disabled = true;
    refs.message.textContent = "Cikis yapiliyor";
    try {
      await logoutAdmin();
      await renderAdmin();
    } catch (error) {
      refs.message.textContent = error.message;
      refs.logout.disabled = false;
    }
  });

  syncCreateExperimentFields(refs.createForm);
  refs.createForm.addEventListener("change", (event) => {
    if (event.target.matches("[data-create-experiment-group]")) syncCreateExperimentFields(refs.createForm);
  });

  refs.createForm.addEventListener("submit", async (event) => {
    event.preventDefault();

    const payload = formToPayload(refs.createForm, { active: true });
    const experimentGroup = refs.createForm.querySelector("[data-create-experiment-group]")?.value || "viewer";
    const isControl = experimentGroup === "control";
    const sourceFile = refs.createForm.querySelector("[data-create-source-file]")?.files?.[0];
    const logoFile = refs.createForm.querySelector("[data-logo-file]")?.files?.[0];
    const sourceSlug = payload.slug || payload.title;

    if (!isControl && !sourceFile) {
      refs.message.textContent = "Once kaynak dosyayi sec";
      return;
    }

    try {
      if (sourceFile) refs.message.textContent = sourceFile.name.toLowerCase().endsWith(".ply")
        ? "PLY yukleniyor ve web icin optimize ediliyor"
        : "Kaynak dosya yukleniyor";
      const upload = sourceFile ? await uploadSplatSource(sourceSlug, sourceFile) : null;
      refs.message.textContent = isControl ? "Kontrol portfoyu olusturuluyor" : "Portfoy ve link olusturuluyor";
      const created = await createAdminViewer({
        ...payload,
        active: !isControl,
        viewerType: isControl ? "webgl-placeholder" : "supersplat",
        scriptUrl: "",
        source: upload?.asset.source || "",
        asset: upload?.asset,
        salesPipeline: {
          experimentGroup,
          trackingStartedAt: toLocalDateValue(new Date())
        }
      });
      if (logoFile) {
        refs.message.textContent = "Logo yukleniyor";
        await uploadLogoFile(created.viewer.slug, logoFile);
      }
      refs.createForm.reset();
      syncCreateExperimentFields(refs.createForm);
      const uploadMessage = splatUploadMessage(upload?.asset, "Kaynak dosya alindi");
      await loadAdmin(isControl
        ? "Kontrol portfoyu deneye eklendi"
        : logoFile ? `${uploadMessage}; logo alindi ve 3D portfoy deneye eklendi` : `${uploadMessage}; 3D portfoy deneye eklendi`);
    } catch (error) {
      refs.message.textContent = error.message;
    }
  });

  refs.content.addEventListener("click", async (event) => {
    const analyticsPreset = event.target.closest("[data-analytics-preset]");
    if (analyticsPreset) {
      const preset = analyticsPreset.dataset.analyticsPreset;
      setAnalyticsFilterPreset(refs.content, analyticsFilter, preset);
      if (preset === "custom") {
        refs.content.querySelector("[data-analytics-from]")?.focus();
        return;
      }

      try {
        await loadAdmin(`Analitik araligi: ${analyticsFilterLabel(analyticsFilter)}`);
      } catch (error) {
        refs.message.textContent = error.message;
      }
      return;
    }

    const analyticsApply = event.target.closest("[data-analytics-apply]");
    if (analyticsApply) {
      const scope = analyticsApply.closest("[data-analytics-filter]");
      const from = scope?.querySelector("[data-analytics-from]")?.value || "";
      const to = scope?.querySelector("[data-analytics-to]")?.value || "";
      if (!isValidCustomDateRange(from, to)) {
        refs.message.textContent = "Gecerli bir baslangic ve bitis tarihi sec";
        return;
      }

      analyticsFilter.preset = "custom";
      analyticsFilter.from = from;
      analyticsFilter.to = to;
      try {
        await loadAdmin(`Analitik araligi: ${analyticsFilterLabel(analyticsFilter)}`);
      } catch (error) {
        refs.message.textContent = error.message;
      }
      return;
    }

    const dataAction = event.target.closest("[data-data-action]");
    if (dataAction) {
      try {
        dataAction.disabled = true;
        if (dataAction.dataset.dataAction === "create-backup") {
          refs.message.textContent = "Yedek olusturuluyor";
          await createAdminBackup();
          await loadAdmin("Manuel yedek olusturuldu");
        }

        if (dataAction.dataset.dataAction === "apply-retention") {
          const removableEvents = Math.max(0, Number(summary?.retentionStatus?.removableEvents) || 0);
          const approved = window.confirm(`${removableEvents} suresi dolmus analitik event silinecek. Islemden once geri donus yedegi alinacak. Devam edilsin mi?`);
          if (!approved) return;
          refs.message.textContent = "Geri donus yedegi aliniyor ve analitik temizleniyor";
          const result = await applyAnalyticsRetention();
          await loadAdmin(`${Number(result.deletedEvents) || 0} suresi dolmus event temizlendi`);
        }

        if (dataAction.dataset.dataAction === "restore-backup") {
          const backupId = dataAction.dataset.backupId || "";
          const approved = window.confirm("Bu yedek portfoy, erisim ve analiz verilerini secilen tarihe geri dondurecek. Devam edilsin mi?");
          if (!approved) return;
          refs.message.textContent = "Yedek dogrulaniyor ve geri yukleniyor";
          await restoreAdminBackup(backupId);
          await loadAdmin("Yedek geri yuklendi; cache yeniden olusturuldu");
        }
      } catch (error) {
        refs.message.textContent = error.message;
      } finally {
        dataAction.disabled = false;
      }
      return;
    }

    const limitTrigger = event.target.closest("[data-limit-trigger]");
    if (limitTrigger) {
      toggleLimitPopover(limitTrigger);
      return;
    }

    const limitStep = event.target.closest("[data-limit-step]");
    if (limitStep) {
      stepLimitValue(limitStep.closest("[data-limit-cell]"), Number(limitStep.dataset.limitStep || 0));
      return;
    }

    const limitUnlimited = event.target.closest("[data-limit-unlimited]");
    if (limitUnlimited) {
      setLimitValue(limitUnlimited.closest("[data-limit-cell]"), "");
      closeLimitPopovers(refs.content);
      return;
    }

    const actionButton = event.target.closest("[data-admin-action]");
    if (!actionButton) return;

    const scope = actionButton.closest("[data-viewer-slug]");
    const slug = scope?.dataset.viewerSlug;
    const viewer = summary?.viewers.find((item) => item.slug === slug);
    if (!slug || !viewer) return;

    try {
      refs.message.textContent = "Islem yapiliyor";

      switch (actionButton.dataset.adminAction) {
        case "toggle-detail": {
          const detail = refs.content.querySelector(`[data-detail-for="${cssEscape(slug)}"]`);
          detail?.classList.toggle("is-hidden");
          refs.message.textContent = detail?.classList.contains("is-hidden") ? "Duzenleme kapatildi" : "Duzenleme acildi";
          break;
        }
        case "toggle-active":
          await updateAdminViewer(slug, { active: !viewer.active });
          await loadAdmin(viewer.active ? "Link aktif de\u011fil yapildi" : "Link aktif edildi");
          break;
        case "save-access":
          await updateAdminViewer(slug, accessPayloadFromRow(scope));
          await loadAdmin("Erisim kurallari guncellendi");
          flashSavedAccessControls(refs.content.querySelector(`.admin-row[data-viewer-slug="${cssEscape(slug)}"]`));
          break;
        case "rotate-token":
          await updateAdminViewer(slug, { rotateShareToken: true });
          await loadAdmin("Paylasim tokeni yenilendi");
          flashCopiedToken(refs.content.querySelector(`.admin-row[data-viewer-slug="${cssEscape(slug)}"]`));
          break;
        case "copy-token": {
          const token = viewer.access?.shareToken || "";
          if (!token) {
            refs.message.textContent = "Kopyalanacak token bulunamadi";
            break;
          }
          flashCopiedToken(scope);
          refs.message.textContent = await copyTextToClipboard(token) ? "Token kopyalandi" : "Token kopyalanamadi";
          break;
        }
        case "add-nav-point":
          addNavigationPointRow(scope);
          refs.message.textContent = "Gezinti noktasi eklendi";
          break;
        case "move-nav-point":
          moveNavigationPointRow(actionButton, actionButton.dataset.direction);
          refs.message.textContent = "Gezinti noktasi sirasi guncellendi";
          break;
        case "remove-nav-point":
          removeNavigationPointRow(actionButton);
          refs.message.textContent = "Gezinti noktasi silindi";
          break;
        case "save-nav-points":
          await updateAdminViewer(slug, { navigationPoints: collectNavigationPoints(scope) });
          await loadAdmin("Gezinti noktalari kaydedildi");
          break;
        case "save-sales-pipeline": {
          const form = scope.querySelector("[data-sales-pipeline-form]");
          if (!form.reportValidity()) break;
          await updateAdminViewer(slug, { salesPipeline: salesPipelinePayload(form) });
          await loadAdmin("Satis sureci guncellendi");
          break;
        }
        case "upload-splat": {
          const file = scope.querySelector("[data-splat-file]")?.files?.[0];
          if (!file) {
            refs.message.textContent = "Once bir splat dosyasi sec";
            break;
          }
          refs.message.textContent = file.name.toLowerCase().endsWith(".ply")
            ? "PLY yukleniyor ve web icin optimize ediliyor"
            : "Splat dosyasi yukleniyor";
          const upload = await uploadSplatFile(slug, file);
          await loadAdmin(splatUploadMessage(upload.asset, "Splat dosyasi yuklendi"));
          break;
        }
        case "save-details": {
          const form = scope.querySelector("[data-edit-form]");
          await updateAdminViewer(slug, formToPayload(form, { active: viewer.active }));
          const logoFile = form.querySelector("[data-logo-file]")?.files?.[0];
          if (logoFile) {
            refs.message.textContent = "Logo yukleniyor";
            await uploadLogoFile(slug, logoFile);
          }
          await loadAdmin(logoFile ? "Portfoy detaylari ve logo guncellendi" : "Portfoy detaylari guncellendi");
          break;
        }
        case "reset-access":
          await resetViewerAccess(slug);
          await loadAdmin("Ziyaret sayaci sifirlandi");
          break;
        case "copy-link": {
          const url = `${location.origin}${viewer.sharePath || `/v/${encodeURIComponent(slug)}`}`;
          refs.message.textContent = await copyTextToClipboard(url) ? "Tokenli viewer linki kopyalandi" : "Link kopyalanamadi";
          break;
        }
      }
    } catch (error) {
      refs.message.textContent = error.message;
    }
  });

  refs.content.addEventListener("input", (event) => {
    const limitInput = event.target.closest("[data-limit-input]");
    if (!limitInput) return;
    limitInput.value = sanitizeLimitValue(limitInput.value);
    updateLimitLabel(limitInput.closest("[data-limit-cell]"));
  });

  refs.content.addEventListener("keydown", (event) => {
    const limitInput = event.target.closest("[data-limit-input]");
    if (!limitInput) return;

    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      event.preventDefault();
      stepLimitValue(limitInput.closest("[data-limit-cell]"), -1);
    }

    if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      event.preventDefault();
      stepLimitValue(limitInput.closest("[data-limit-cell]"), 1);
    }

    if (event.key === "Enter" || event.key === "Escape") {
      closeLimitPopovers(refs.content);
    }
  });


  refs.content.addEventListener("change", async (event) => {
    const experimentSelect = event.target.closest("[data-experiment-group]");
    if (experimentSelect) {
      syncSalesExperimentFields(experimentSelect.closest("[data-sales-pipeline-form]"));
      return;
    }

    const activeSelect = event.target.closest("[data-active-select]");
    if (!activeSelect) return;

    const scope = activeSelect.closest("[data-viewer-slug]");
    const slug = scope?.dataset.viewerSlug;
    const viewer = summary?.viewers.find((item) => item.slug === slug);
    if (!slug || !viewer) return;

    const nextActive = activeSelect.value === "active";
    if (nextActive === viewer.active) return;

    try {
      activeSelect.disabled = true;
      refs.message.textContent = "Durum guncelleniyor";
      await updateAdminViewer(slug, { active: nextActive });
      await loadAdmin(nextActive ? "Link aktif edildi" : "Link aktif deÄŸil yapildi");
    } catch (error) {
      activeSelect.value = viewer.active ? "active" : "inactive";
      activeSelect.disabled = false;
      refs.message.textContent = error.message;
    }
  });

  try {
    await loadAdmin();
  } catch (error) {
    refs.message.textContent = error.message;
    refs.content.innerHTML = `<p class="admin-error">${escapeHtml(refs.message.textContent)}</p>`;
  }
}
function adminTemplate() {
  return `
    <main class="admin-page">
      <header class="admin-header">
        <div>
          <p class="eyebrow">MVP kontrol paneli</p>
          <h1>3D Viewer Portfoyu</h1>
          <p class="admin-subtitle">Supersplat hazir olana kadar link, portfoy ve data kontrol katmani burada gelisiyor.</p>
        </div>
        <div class="admin-header-actions">
          <a href="/">Demo viewer</a>
          <button type="button" data-admin-logout>Cikis</button>
        </div>
      </header>

      <section class="admin-panel admin-create-panel">
        <div>
          <p class="eyebrow">Yeni portfoy</p>
          <h2>Deney portfoyu olustur</h2>
        </div>
        <form class="admin-form" data-create-form>
          <label class="admin-form-full experiment-create-type">
            Portfoy tipi
            <select name="experimentGroup" autocomplete="off" data-create-experiment-group>
              <option value="viewer" selected>3D Viewer</option>
              <option value="control">Kontrol / standart ilan</option>
              <option value="unassigned">Deneye dahil degil</option>
            </select>
          </label>
          <div class="source-upload-field admin-form-full" data-create-source-field>
            <label>
              Kaynak dosya
              <input name="sourceFile" type="file" data-create-source-file required accept=".ply,.sog" />
            </label>
            <p data-create-source-note>.ply veya .sog export dosyasi secildikten sonra portfoy ve link olusur.</p>
          </div>
          ${propertyFieldsTemplate({
            title: "Yeni 2+1 Daire",
            slug: `portfoy-${Date.now().toString().slice(-6)}`,
            agencyName: "Demo Realty",
            agencyShortName: "DR",
            agencyLogoUrl: "",
            productBrandName: "Splat Viewer",
            rooms: "2+1",
            size: "90 m2",
            district: "Istanbul",
            priceLabel: "Fiyat gorusmede",
            description: "3D splat deneyimiyle gezi oncesi evi detayli incelemek icin hazir portfoy.",
            phoneNumber: "",
            email: "info@example.com",
            viewerType: "webgl-placeholder",
            viewerUrl: "",
            scriptUrl: "",
            source: "",
            quality: "adaptive"
          }, { slugReadonly: false })}
          <button type="submit" class="admin-primary" data-create-submit>Dosyayi yukle ve 3D portfoy olustur</button>
        </form>
      </section>

      <p class="admin-message" data-admin-message>Veriler yukleniyor</p>
      <section class="admin-grid" data-admin-content></section>
    </main>
  `;
}

function syncCreateExperimentFields(form) {
  const group = form.querySelector("[data-create-experiment-group]")?.value || "viewer";
  const isControl = group === "control";
  const source = form.querySelector("[data-create-source-file]");
  const sourceField = form.querySelector("[data-create-source-field]");
  const note = form.querySelector("[data-create-source-note]");
  const submit = form.querySelector("[data-create-submit]");
  if (source) {
    source.required = !isControl;
    source.disabled = isControl;
    if (isControl) source.value = "";
  }
  sourceField?.classList.toggle("is-control-record", isControl);
  if (note) note.textContent = isControl
    ? "Kontrol kaydi halka acilmaz ve splat dosyasi kullanmaz."
    : ".ply veya .sog export dosyasi secildikten sonra portfoy ve link olusur.";
  if (submit) submit.textContent = isControl
    ? "Kontrol portfoyu olustur"
    : group === "viewer" ? "Dosyayi yukle ve 3D portfoy olustur" : "Dosyayi yukle ve portfoy olustur";
}
const analyticsFilterPresets = [
  { value: "all", label: "Tum zamanlar" },
  { value: "today", label: "Bugun" },
  { value: "7d", label: "Son 7 gun" },
  { value: "30d", label: "Son 30 gun" },
  { value: "custom", label: "Ozel" }
];
const analyticsDateFormatter = new Intl.DateTimeFormat("tr-TR", {
  day: "2-digit",
  month: "short",
  year: "numeric"
});

function createAnalyticsFilterState() {
  const today = new Date();
  const from = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  return {
    preset: "all",
    from: toLocalDateValue(from),
    to: toLocalDateValue(today)
  };
}

function createAnalyticsFilterBar(filter) {
  const section = document.createElement("section");
  const isCustom = filter.preset === "custom";
  section.className = "analytics-filter";
  section.dataset.analyticsFilter = "";
  section.innerHTML = `
    <div class="analytics-filter-summary">
      <span>Davranis analizi</span>
      <strong>${escapeHtml(analyticsFilterLabel(filter))}</strong>
      <small>Ziyaret sayisi: toplam</small>
    </div>
    <div class="analytics-filter-controls">
      <div class="analytics-filter-presets" role="group" aria-label="Analitik tarih araligi">
        ${analyticsFilterPresets.map(({ value, label }) => `
          <button
            type="button"
            class="${filter.preset === value ? "is-active" : ""}"
            data-analytics-preset="${value}"
            aria-pressed="${filter.preset === value}"
          >${label}</button>
        `).join("")}
      </div>
      <div class="analytics-filter-custom" data-analytics-custom ${isCustom ? "" : "hidden"}>
        <label>
          <span>Baslangic</span>
          <input type="date" name="analyticsFrom" autocomplete="off" data-analytics-from value="${escapeHtml(filter.from)}" />
        </label>
        <label>
          <span>Bitis</span>
          <input type="date" name="analyticsTo" autocomplete="off" data-analytics-to value="${escapeHtml(filter.to)}" />
        </label>
        <button type="button" data-analytics-apply>Uygula</button>
      </div>
    </div>
  `;
  return section;
}

function setAnalyticsFilterPreset(content, filter, preset) {
  if (!analyticsFilterPresets.some((item) => item.value === preset)) return;
  filter.preset = preset;

  content.querySelectorAll("[data-analytics-preset]").forEach((button) => {
    const active = button.dataset.analyticsPreset === preset;
    button.classList.toggle("is-active", active);
    button.setAttribute("aria-pressed", String(active));
  });

  const custom = content.querySelector("[data-analytics-custom]");
  if (custom) custom.hidden = preset !== "custom";
}

function analyticsRangeForFilter(filter) {
  if (filter.preset === "all") return null;
  if (filter.preset === "custom") {
    const start = parseLocalDateValue(filter.from);
    const end = parseLocalDateValue(filter.to);
    if (!start || !end) return null;
    end.setDate(end.getDate() + 1);
    return { from: start.toISOString(), to: end.toISOString() };
  }

  const days = filter.preset === "today" ? 1 : filter.preset === "7d" ? 7 : 30;
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { from: start.toISOString(), to: end.toISOString() };
}

function analyticsFilterLabel(filter) {
  if (filter.preset !== "custom") {
    return analyticsFilterPresets.find((item) => item.value === filter.preset)?.label || "Tum zamanlar";
  }

  const from = parseLocalDateValue(filter.from);
  const to = parseLocalDateValue(filter.to);
  return from && to
    ? `${analyticsDateFormatter.format(from)} - ${analyticsDateFormatter.format(to)}`
    : "Ozel aralik";
}

function isValidCustomDateRange(fromValue, toValue) {
  const from = parseLocalDateValue(fromValue);
  const to = parseLocalDateValue(toValue);
  if (!from || !to || from > to) return false;
  return to.getTime() - from.getTime() + 24 * 60 * 60 * 1000 <= 5 * 366 * 24 * 60 * 60 * 1000;
}

function parseLocalDateValue(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;

  const [, year, month, day] = match.map(Number);
  const date = new Date(year, month - 1, day);
  return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day
    ? date
    : null;
}

function toLocalDateValue(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function createDataSafetyPanel(summary, analyticsFilter) {
  const section = document.createElement("section");
  const status = summary.backupStatus || { backups: [], maxBackups: 12, lastBackupAt: null };
  const backups = Array.isArray(status.backups) ? status.backups : [];
  const retention = summary.retentionStatus || {};
  const policy = retention.policy || { cleanDays: 730, suspiciousDays: 90, auditDays: 180 };
  const removableEvents = Math.max(0, Number(retention.removableEvents) || 0);
  const removable = retention.removable || { clean: 0, suspicious: 0, audit: 0 };
  const traffic = summary.trafficStatus || { blockedRequests: 0 };
  const range = analyticsRangeForFilter(analyticsFilter);
  const reasonLabels = {
    automatic: "Otomatik",
    manual: "Manuel",
    "pre-restore": "Geri yukleme oncesi",
    "pre-privacy": "Privacy donusumu oncesi",
    "pre-retention": "Analitik temizligi oncesi"
  };
  const backupRows = backups.length
    ? backups.map((backup) => `
      <div class="backup-row">
        <span><strong>${escapeHtml(reasonLabels[backup.reason] || backup.reason)}</strong><small>${escapeHtml(formatDateTime(backup.createdAt))}</small></span>
        <span>${escapeHtml(formatFileSize(backup.sizeBytes))}</span>
        <button type="button" data-data-action="restore-backup" data-backup-id="${escapeHtml(backup.id)}">Geri yukle</button>
      </div>
    `).join("")
    : '<p class="backup-empty">Henuz yedek yok</p>';

  section.className = "data-safety-panel";
  section.setAttribute("aria-labelledby", "data-safety-title");
  section.innerHTML = `
    <div class="data-safety-header">
      <div>
        <p class="eyebrow">Veri guvenligi</p>
        <h2 id="data-safety-title">Rapor, saklama ve yedekler</h2>
      </div>
      <div class="data-safety-actions">
        <a href="${escapeHtml(adminExportUrl("csv", range))}" download>CSV raporu</a>
        <a href="${escapeHtml(adminExportUrl("json", range))}" download>JSON raporu</a>
        <button type="button" class="admin-primary" data-data-action="create-backup">Yeni yedek</button>
      </div>
    </div>
    <div class="data-safety-status">
      <span><small>Son yedek</small><strong>${escapeHtml(status.lastBackupAt ? formatDateTime(status.lastBackupAt) : "Yok")}</strong></span>
      <span><small>Saklanan yedek</small><strong>${backups.length} / ${Number(status.maxBackups) || 12}</strong></span>
      <span><small>Rapor araligi</small><strong>${escapeHtml(analyticsFilterLabel(analyticsFilter))}</strong></span>
      <span><small>Saklama politikasi</small><strong>${Number(policy.cleanDays)}g temiz / ${Number(policy.suspiciousDays)}g supheli / ${Number(policy.auditDays)}g audit</strong></span>
    </div>
    <div class="retention-control">
      <span>
        <strong>Analitik yasam dongusu</strong>
        <small>${Number(retention.totalEvents) || 0} event / ${Number(traffic.blockedRequests) || 0} aktif surec engeli</small>
      </span>
      <span class="${removableEvents ? "has-removable-events" : "is-retention-clean"}">
        ${removableEvents ? `${removableEvents} silinecek (${Number(removable.clean) || 0} temiz, ${Number(removable.suspicious) || 0} supheli, ${Number(removable.audit) || 0} audit)` : "Temizlik gerekmiyor"}
      </span>
      <button type="button" data-data-action="apply-retention" ${removableEvents ? "" : "disabled"}>Suresi dolanlari temizle</button>
    </div>
    <div class="backup-list" aria-label="Yedek surumleri">${backupRows}</div>
  `;
  return section;
}

function formatFileSize(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
function createAdminSummary(summary, analyticsFilter = createAnalyticsFilterState()) {
  const totals = summary.viewers.reduce(
    (acc, viewer) => {
      acc.visits += viewer.metrics.visits;
      acc.events += viewer.metrics.events;
      acc.contact += viewer.metrics.contactClicks;
      acc.share += viewer.metrics.shareClicks;
      acc.suspicious += viewer.metrics.suspiciousEvents;
      acc.physicalViewings += Number(viewer.salesPipeline?.physicalViewings) || 0;
      acc.offers += Number(viewer.salesPipeline?.offers) || 0;
      acc.sold += viewer.salesPipeline?.status === "sold" ? 1 : 0;
      return acc;
    },
    { visits: 0, events: 0, contact: 0, share: 0, suspicious: 0, physicalViewings: 0, offers: 0, sold: 0 }
  );
  const blockedCount = summary.viewers.filter((viewer) => !viewer.accessStatus.allowed).length;

  const nodes = [
    createAnalyticsFilterBar(analyticsFilter),
    createDataSafetyPanel(summary, analyticsFilter),
    metricCard("Aktif ev", String(summary.viewers.filter((viewer) => viewer.active).length)),
    metricCard("Ziyaret (toplam)", String(summary.totalVisits ?? totals.visits)),
    metricCard("Iletisim", String(totals.contact)),
    metricCard("Supheli", String(totals.suspicious)),
    metricCard("Paylasim", String(totals.share)),
    metricCard("Fiziksel gezi (toplam)", String(totals.physicalViewings)),
    metricCard("Teklif (toplam)", String(totals.offers)),
    metricCard("Satildi", String(totals.sold)),
    metricCard("Event", String(totals.events)),
    metricCard("Aktif deÄŸil/limitli", String(blockedCount)),
    metricCard("Portfoy", String(summary.viewers.length))
  ];

  const table = document.createElement("section");
  table.className = "admin-table admin-control-table";
  table.innerHTML = `
    <div class="admin-row admin-row-head admin-control-row">
      <span>Ev</span>
      <span>Durum</span>
      <span>Ziyaret</span>
      <span>Etkilesim</span>
      <span>Limit</span>
      <span>Son tarih</span>
      <span>Token</span>
      <span>Islem</span>
    </div>
  `;

  for (const viewer of summary.viewers) {
    table.appendChild(createViewerRow(viewer, analyticsFilter));
    table.appendChild(createViewerDetail(viewer, analyticsFilter));
  }

  nodes.push(createExperimentComparison(summary), createPortfolioPerformance(summary, analyticsFilter), createSalesOutcomeReport(summary), table);
  return nodes;
}

function createViewerRow(viewer, analyticsFilter) {
  const row = document.createElement("div");
  const pipeline = normalizeClientSalesPipeline(viewer.salesPipeline);
  const isControl = pipeline.experimentGroup === "control";
  const limitInfo = getLimitInfo(viewer);
  const statusCell = isControl
    ? `<span class="experiment-group-badge is-control">Kontrol</span>`
    : `<select class="status-select ${viewer.active ? "is-live" : "is-blocked"}" name="activeStatus" data-active-select aria-label="Durum" autocomplete="off">
        <option value="active" ${selected(viewer.active ? "active" : "inactive", "active")}>Aktif</option>
        <option value="inactive" ${selected(viewer.active ? "active" : "inactive", "inactive")}>Aktif degil</option>
      </select>`;
  const limitCell = isControl ? '<span class="admin-na">-</span>' : `
    <span class="limit-cell ${limitInfo.className}" data-limit-cell data-used-visits="${limitInfo.used}">
      <button type="button" class="limit-trigger" data-limit-trigger aria-expanded="false">
        <strong data-limit-label>${limitInfo.label}</strong>
        <span aria-hidden="true">v</span>
      </button>
      <div class="limit-popover" data-limit-popover hidden>
        <div class="limit-stepper" aria-label="Ziyaret limiti">
          <button type="button" class="limit-arrow" data-limit-step="-1" aria-label="Limiti azalt">&lt;</button>
          <input name="maxVisits" autocomplete="off" data-access-field="maxVisits" data-limit-input inputmode="numeric" pattern="[0-9]*" value="${limitInfo.remainingValue}" placeholder="Limitsiz" />
          <button type="button" class="limit-arrow" data-limit-step="1" aria-label="Limiti artir">&gt;</button>
        </div>
        <small class="limit-note" data-limit-note>${limitInfo.note}</small>
        <button type="button" class="limit-unlimited" data-limit-unlimited>Limitsiz</button>
      </div>
    </span>`;
  const actions = isControl
    ? '<button type="button" data-admin-action="toggle-detail">Duzenle</button>'
    : `<a href="${escapeHtml(adminPreviewUrl(viewer))}">Ac</a>
      <a href="${escapeHtml(adminHeatmapUrl(viewer, analyticsFilter))}" target="_blank" rel="noreferrer">Isi haritasi</a>
      <button type="button" data-admin-action="copy-link">Kopyala</button>
      <button type="button" data-admin-action="save-access">Limit kaydet</button>
      <button type="button" data-admin-action="rotate-token">Token yenile</button>
      <button type="button" data-admin-action="copy-token">Token kopyala</button>
      <button type="button" data-admin-action="toggle-detail">Duzenle</button>
      <button type="button" data-admin-action="reset-access">Sayac sifirla</button>
      <button type="button" data-admin-action="toggle-active">${viewer.active ? "Aktif degil yap" : "Aktif yap"}</button>`;
  const primaryMetric = isControl ? safeSalesCount(viewer.salesMetrics?.comparisonViews) : viewer.metrics.visits;
  const contactMetric = isControl ? safeSalesCount(viewer.salesMetrics?.comparisonContacts) : viewer.metrics.contactClicks;

  row.className = `admin-row admin-control-row ${isControl ? "is-control-record" : ""}`;
  row.dataset.viewerSlug = viewer.slug;
  row.innerHTML = `
    <span>
      <strong>${escapeHtml(viewer.title)}</strong>
      <small>${escapeHtml(viewer.slug)} / ${escapeHtml(viewer.agency.name || "")} / ${escapeHtml(experimentGroupLabels[pipeline.experimentGroup])}</small>
      ${isControl ? "" : `<a class="admin-mobile-heatmap-link" href="${escapeHtml(adminHeatmapUrl(viewer, analyticsFilter))}" target="_blank" rel="noreferrer">Isi haritasi</a>`}
    </span>
    <span>${statusCell}</span>
    <span>
      ${primaryMetric} ${isControl ? "goruntuleme" : "ziyaret"}<br>
      <small>${isControl ? "manuel kontrol verisi" : `${viewer.metrics.uniqueSessions} oturum / ${viewer.metrics.avgEngagedSeconds}s ort.`}</small>
    </span>
    <span>
      ${contactMetric} iletisim<br>
      <small>${isControl ? `${pipeline.physicalViewings} fiziksel gezi` : `${viewer.metrics.shareClicks} paylasim / ${viewer.metrics.suspiciousEvents} supheli`}</small>
    </span>
    ${limitCell}
    ${isControl ? '<span class="admin-na">-</span><span class="admin-na">-</span>' : `<span><input name="expiresAt" autocomplete="off" data-access-field="expiresAt" type="datetime-local" value="${toLocalDatetimeInput(viewer.access.expiresAt)}" /></span><span class="token-cell"><small>${tokenPreview(viewer.access.shareToken)}</small></span>`}
    <span class="admin-row-actions">${actions}</span>
  `;
  return row;
}
function createViewerDetail(viewer, analyticsFilter) {
  const detail = document.createElement("div");
  const isControl = normalizeClientSalesPipeline(viewer.salesPipeline).experimentGroup === "control";
  detail.className = `admin-detail-panel is-hidden ${isControl ? "is-control-record" : ""}`;
  detail.dataset.viewerSlug = viewer.slug;
  detail.dataset.detailFor = viewer.slug;
  detail.innerHTML = `
    <form class="admin-form admin-edit-form" data-edit-form>
      ${propertyFieldsTemplate(viewerToFormValues(viewer), { slugReadonly: true })}
      <button type="button" class="admin-primary" data-admin-action="save-details">Portfoyu kaydet</button>
    </form>
    <section class="splat-upload-panel">
      <div>
        <p class="eyebrow">Kaynak dosya</p>
        <h3>Export dosyasini degistir</h3>
        <p class="splat-upload-note">.sog dosyasi dogrudan kullanilir. .ply yuklenirse kaynak dosya korunur ve viewer icin otomatik olarak daha hafif .sog uretilir.</p>
      </div>
      <div class="splat-upload-actions">
        <input type="file" name="splatFile" data-splat-file accept=".ply,.sog" />
        <button type="button" class="admin-primary" data-admin-action="upload-splat">Splat yukle</button>
        <small>Mevcut: ${escapeHtml(viewerAssetLabel(viewer))}</small>
      </div>
    </section>
    ${navigationPointsPanel(viewer)}
    ${salesPipelinePanel(viewer)}
    <section class="analytics-panel">
      <div>
        <p class="eyebrow">Analitik</p>
        <h3>${escapeHtml(viewer.title)}</h3>
      </div>
      <div class="analytics-grid">
        ${analyticsTile("Temiz event", viewer.analytics.sampledEvents ?? viewer.analytics.total)}
        ${analyticsTile("Oturum", viewer.analytics.uniqueSessions)}
        ${analyticsTile("Iletisim", viewer.metrics.contactClicks)}
        ${analyticsTile("Paylasim", viewer.metrics.shareClicks)}
        ${analyticsTile("Supheli", viewer.metrics.suspiciousEvents)}
        ${analyticsTile("Ort. sure", `${viewer.metrics.avgEngagedSeconds}s`)}
      </div>
      ${conversionFunnelTemplate(viewer.analytics.funnel)}
      <div class="analytics-breakdown">
        <div>
          <strong title="Anonim oturum davranislarindan uretilen pazarlama sinyalidir.">Niyet sinyali (anonim)</strong>
          ${intentBreakdownTemplate(viewer.analytics.intentSignals)}
        </div>
        <div>
          <strong>Supheli trafik nedeni</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.suspiciousBreakdown, {
            rate_limit: "Istek limiti",
            automated_client: "Otomasyon istemcisi",
            event_burst: "Event patlamasi",
            identity_mismatch: "Ziyaret kimligi uyusmazligi",
            timing: "Zaman akisi",
            sequence: "Event sirasi",
            other: "Diger",
            legacy: "Eski skor"
          }, "Supheli trafik yok")}
        </div>
        <div>
          <strong>Trafik kaynagi</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.trafficSources, {}, "Henuz kaynak olcumu yok")}
        </div>
        <div>
          <strong>Kampanya</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.campaigns, {}, "Henuz UTM kampanyasi yok")}
        </div>
        <div>
          <strong>Trafik kanali</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.trafficMediums, {}, "Henuz kanal olcumu yok")}
        </div>
        <div>
          <strong>Cihaz profili</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.deviceTypes, { desktop: "Masaustu", mobile: "Mobil", tablet: "Tablet", other: "Diger" }, "Henuz cihaz olcumu yok")}
        </div>
        <div>
          <strong>Tarayici</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.browsers, { edge: "Edge", opera: "Opera", samsung: "Samsung Internet", firefox: "Firefox", chrome: "Chrome", safari: "Safari", other: "Diger" }, "Henuz tarayici olcumu yok")}
        </div>
        <div>
          <strong>Isletim sistemi</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.operatingSystems, { windows: "Windows", android: "Android", ios: "iOS", macos: "macOS", linux: "Linux", other: "Diger" }, "Henuz sistem olcumu yok")}
        </div>
        <div>
          <strong>Temiz event tipleri</strong>
          ${eventBreakdownTemplate(viewer.analytics.sampledTypes || viewer.analytics.types)}
        </div>
        <div>
          <strong>Gezinme modlari</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.navigationModes, { drone: "Drone", human: "Human", step: "Step" }, "Henuz mod kullanimi yok")}
        </div>
        <div>
          <strong>Navigation point ilgisi</strong>
          ${navigationPointBreakdownTemplate(viewer)}
        </div>
        <div>
          <strong>Iletisim tercihi</strong>
          ${analyticsMapBreakdownTemplate(viewer.analytics.contactMethods, { phone: "Telefon", email: "E-mail" }, "Henuz iletisim tercihi yok")}
        </div>
      </div>
    </section>
  `;
  return detail;
}

const salesPipelineStatusLabels = Object.freeze({
  active: "Satista",
  negotiation: "Gorusmede",
  sold: "Satildi",
  withdrawn: "Yayindan kaldirildi"
});
const experimentGroupLabels = Object.freeze({
  unassigned: "Deneye dahil degil",
  viewer: "3D Viewer",
  control: "Kontrol / standart ilan"
});

function salesPipelinePanel(viewer) {
  const pipeline = normalizeClientSalesPipeline(viewer.salesPipeline);
  const isControl = pipeline.experimentGroup === "control";
  const isViewer = pipeline.experimentGroup === "viewer";
  const onlineViews = isControl
    ? safeSalesCount(viewer.salesMetrics?.comparisonViews)
    : isViewer ? safeSalesCount(viewer.salesMetrics?.comparisonViews) : safeSalesCount(viewer.salesMetrics?.onlineSessions);
  const onlineContacts = isControl
    ? safeSalesCount(viewer.salesMetrics?.comparisonContacts)
    : isViewer ? safeSalesCount(viewer.salesMetrics?.comparisonContacts) : safeSalesCount(viewer.salesMetrics?.contactedSessions);
  const soldCount = pipeline.status === "sold" ? 1 : 0;
  const onlineLabel = isControl ? "Ilan goruntuleme" : "3D oturum";
  const metricDetail = isControl ? "manuel kontrol verisi" : isViewer ? "takip sonrasi" : "deney disi / tum zamanlar";
  const controlHidden = isControl ? "" : "hidden";
  const trackingRequired = pipeline.experimentGroup === "unassigned" ? "" : "required";
  return `
    <section class="sales-pipeline-panel">
      <div class="sales-pipeline-header">
        <div>
          <p class="eyebrow">Sonuc takibi</p>
          <h3>Satis sureci</h3>
        </div>
        <span class="experiment-group-badge is-${pipeline.experimentGroup}">${escapeHtml(experimentGroupLabels[pipeline.experimentGroup])}</span>
      </div>
      <div class="sales-chain" role="list" aria-label="Satis sureci ozeti">
        ${salesChainStepTemplate(onlineLabel, onlineViews, metricDetail)}
        ${salesChainStepTemplate("Online iletisim", onlineContacts, metricDetail)}
        ${salesChainStepTemplate("Fiziksel gezi", pipeline.physicalViewings, "admin kaydi")}
        ${salesChainStepTemplate("Teklif", pipeline.offers, "admin kaydi")}
        ${salesChainStepTemplate("Satis", soldCount, salesPipelineStatusLabels[pipeline.status])}
      </div>
      <form class="sales-pipeline-form" data-sales-pipeline-form>
        <label>
          Deney grubu
          <select name="experimentGroup" autocomplete="off" data-experiment-group>
            ${Object.entries(experimentGroupLabels).map(([value, label]) => `<option value="${value}" ${selected(pipeline.experimentGroup, value)}>${label}</option>`).join("")}
          </select>
        </label>
        <label>
          Durum
          <select name="status" autocomplete="off">
            ${Object.entries(salesPipelineStatusLabels).map(([value, label]) => `<option value="${value}" ${selected(pipeline.status, value)}>${label}</option>`).join("")}
          </select>
        </label>
        <label>
          Takip baslangici
          <input type="date" name="trackingStartedAt" autocomplete="off" ${trackingRequired} value="${escapeHtml(pipeline.trackingStartedAt || "")}" />
        </label>
        <label data-control-metric ${controlHidden}>
          Ilan goruntuleme
          <input type="number" name="manualOnlineViews" autocomplete="off" min="0" max="1000000" step="1" value="${pipeline.manualOnlineViews}" />
        </label>
        <label data-control-metric ${controlHidden}>
          Ilan iletisim
          <input type="number" name="manualOnlineContacts" autocomplete="off" min="0" max="1000000" step="1" value="${pipeline.manualOnlineContacts}" />
        </label>
        <label>
          Fiziksel gezi
          <input type="number" name="physicalViewings" autocomplete="off" min="0" max="1000000" step="1" value="${pipeline.physicalViewings}" />
        </label>
        <label>
          Teklif
          <input type="number" name="offers" autocomplete="off" min="0" max="1000000" step="1" value="${pipeline.offers}" />
        </label>
        <label>
          Satis tarihi
          <input type="date" name="soldAt" autocomplete="off" value="${escapeHtml(pipeline.soldAt || "")}" />
        </label>
        <label>
          Satis fiyati
          <input name="salePrice" autocomplete="off" maxlength="80" value="${escapeHtml(pipeline.salePrice)}" placeholder="Orn. 8.500.000 TL" />
        </label>
        <label class="sales-pipeline-notes">
          Surec notu
          <textarea name="notes" autocomplete="off" maxlength="800" placeholder="Kisisel veri icermeyen surec notu">${escapeHtml(pipeline.notes)}</textarea>
        </label>
        <div class="sales-pipeline-actions">
          <small>Son guncelleme: ${formatDateTime(pipeline.updatedAt)}</small>
          <button type="button" class="admin-primary" data-admin-action="save-sales-pipeline">Satis ve deney verisini kaydet</button>
        </div>
      </form>
    </section>
  `;
}
function salesChainStepTemplate(label, value, detail) {
  return `
    <span class="sales-chain-step" role="listitem">
      <small>${escapeHtml(label)}</small>
      <strong>${safeSalesCount(value)}</strong>
      <b>${escapeHtml(detail)}</b>
    </span>
  `;
}

function normalizeClientSalesPipeline(value = {}) {
  const status = salesPipelineStatusLabels[value.status] ? value.status : "active";
  const experimentGroup = experimentGroupLabels[value.experimentGroup] ? value.experimentGroup : "unassigned";
  return {
    status,
    experimentGroup,
    experimentAssignedAt: value.experimentAssignedAt || null,
    manualOnlineViews: experimentGroup === "control" ? safeSalesCount(value.manualOnlineViews) : 0,
    manualOnlineContacts: experimentGroup === "control" ? safeSalesCount(value.manualOnlineContacts) : 0,
    trackingStartedAt: dateOnlyValue(value.trackingStartedAt),
    physicalViewings: safeSalesCount(value.physicalViewings),
    offers: safeSalesCount(value.offers),
    soldAt: status === "sold" ? dateOnlyValue(value.soldAt) : null,
    salePrice: status === "sold" ? String(value.salePrice || "") : "",
    notes: String(value.notes || ""),
    updatedAt: value.updatedAt || null
  };
}

function salesPipelinePayload(form) {
  const values = new FormData(form);
  return {
    experimentGroup: values.get("experimentGroup") || "unassigned",
    status: values.get("status"),
    trackingStartedAt: values.get("trackingStartedAt") || null,
    manualOnlineViews: values.get("manualOnlineViews") || 0,
    manualOnlineContacts: values.get("manualOnlineContacts") || 0,
    physicalViewings: values.get("physicalViewings") || 0,
    offers: values.get("offers") || 0,
    soldAt: values.get("soldAt") || null,
    salePrice: values.get("salePrice") || "",
    notes: values.get("notes") || ""
  };
}

function syncSalesExperimentFields(form) {
  const group = form.querySelector("[data-experiment-group]")?.value || "unassigned";
  form.querySelectorAll("[data-control-metric]").forEach((field) => {
    field.hidden = group !== "control";
  });
  const trackingStart = form.elements.trackingStartedAt;
  if (trackingStart) trackingStart.required = group !== "unassigned";
}

function safeSalesCount(value) {
  const count = Number(value);
  return Number.isInteger(count) && count >= 0 ? count : 0;
}

function dateOnlyValue(value) {
  const text = String(value || "");
  return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : null;
}

function navigationPointsPanel(viewer) {
  const points = Array.isArray(viewer.navigationPoints) ? viewer.navigationPoints : [];
  return `
    <section class="navigation-points-panel" data-navigation-points-panel>
      <div class="navigation-points-header">
        <div>
          <p class="eyebrow">Navigation points</p>
          <h3>Step / Points sirasi</h3>
          <p>Step modu bu sirayla gezer. Elle girilen point yaw/pitch/distance, capture ile alinan point camera pose olarak saklanir.</p>
        </div>
        <div class="navigation-points-actions">
          <a href="${escapeHtml(captureViewerUrl(viewer))}" target="_blank" rel="noreferrer">Capture in viewer</a>
          <button type="button" data-admin-action="add-nav-point">Point ekle</button>
          <button type="button" class="admin-primary" data-admin-action="save-nav-points">Points kaydet</button>
        </div>
      </div>
      <div class="navigation-points-list" data-navigation-points-list>
        ${navigationPointRowsTemplate(points)}
      </div>
    </section>
  `;
}

function adminPreviewUrl(viewer) {
  const base = viewer.sharePath || `/v/${encodeURIComponent(viewer.slug)}`;
  return `${base}${base.includes("?") ? "&" : "?"}preview=1`;
}

function adminHeatmapUrl(viewer, analyticsFilter) {
  const url = new URL(adminPreviewUrl(viewer), location.origin);
  url.searchParams.set("analyticsHeatmap", "1");
  const range = analyticsRangeForFilter(analyticsFilter);
  if (range) {
    url.searchParams.set("heatmapFrom", range.from);
    url.searchParams.set("heatmapTo", range.to);
  }
  return `${url.pathname}${url.search}`;
}

function captureViewerUrl(viewer) {
  const base = viewer.sharePath || `/v/${encodeURIComponent(viewer.slug)}`;
  return `${base}${base.includes("?") ? "&" : "?"}capture=1`;
}

function navigationPointRowsTemplate(points = []) {
  if (!points.length) {
    return `<p class="empty-copy" data-navigation-empty>Henuz ozel point yok; viewer eski Salon/Mutfak/Oda fallback sirasiyla calisir.</p>`;
  }
  return points.map(navigationPointRowTemplate).join("");
}

function navigationPointRowTemplate(point = {}, index = 0) {
  const label = point.label || `Point ${index + 1}`;
  const isCaptured = Boolean(point.position);
  const yaw = isCaptured ? "" : formatNavNumber(point.yaw, index * 0.45 - 0.45);
  const pitch = isCaptured ? "" : formatNavNumber(point.pitch, -0.08);
  const distance = isCaptured ? "" : formatNavNumber(point.distance, 6.5);
  return `
    <div class="navigation-point-row ${isCaptured ? "is-captured" : ""}" data-navigation-point-row>
      <input type="hidden" name="navPointId" data-nav-field="id" value="${escapeHtml(point.id || "")}" />
      <input type="hidden" name="navPointPosition" data-nav-field="position" value="${escapeHtml(point.position ? JSON.stringify(point.position) : "")}" />
      <input type="hidden" name="navPointTarget" data-nav-field="target" value="${escapeHtml(point.target ? JSON.stringify(point.target) : "")}" />
      <div class="navigation-point-order" aria-label="Point sirasi">
        <button type="button" data-admin-action="move-nav-point" data-direction="up" title="Yukari tasi">^</button>
        <button type="button" data-admin-action="move-nav-point" data-direction="down" title="Asagi tasi">v</button>
      </div>
      <label>
        Point name
        <input name="navPointLabel" autocomplete="off" data-nav-field="label" value="${escapeHtml(label)}" />
        <small>${isCaptured ? "Captured camera pose" : "Orbit point"}</small>
      </label>
      <label>
        Yaw
        <input name="navPointYaw" autocomplete="off" data-nav-field="yaw" type="number" step="0.01" value="${escapeHtml(yaw)}" placeholder="captured" ${isCaptured ? "disabled" : ""} />
      </label>
      <label>
        Pitch
        <input name="navPointPitch" autocomplete="off" data-nav-field="pitch" type="number" step="0.01" value="${escapeHtml(pitch)}" placeholder="captured" ${isCaptured ? "disabled" : ""} />
      </label>
      <label>
        Distance
        <input name="navPointDistance" autocomplete="off" data-nav-field="distance" type="number" step="0.1" min="0.1" value="${escapeHtml(distance)}" placeholder="captured" ${isCaptured ? "disabled" : ""} />
      </label>
      <button type="button" class="navigation-point-remove" data-admin-action="remove-nav-point">Sil</button>
    </div>
  `;
}

function addNavigationPointRow(scope) {
  const list = scope.querySelector("[data-navigation-points-list]");
  if (!list) return;
  list.querySelector("[data-navigation-empty]")?.remove();
  const index = list.querySelectorAll("[data-navigation-point-row]").length;
  const template = document.createElement("template");
  template.innerHTML = navigationPointRowTemplate({ label: `Point ${index + 1}` }, index).trim();
  list.append(template.content.firstElementChild);
}

function moveNavigationPointRow(button, direction) {
  const row = button.closest("[data-navigation-point-row]");
  const list = button.closest("[data-navigation-points-list]");
  if (!row || !list) return;

  if (direction === "up") {
    const previous = row.previousElementSibling;
    if (previous?.matches("[data-navigation-point-row]")) list.insertBefore(row, previous);
    return;
  }

  const next = row.nextElementSibling;
  if (next?.matches("[data-navigation-point-row]")) list.insertBefore(next, row);
}

function removeNavigationPointRow(button) {
  const panel = button.closest("[data-navigation-points-panel]");
  button.closest("[data-navigation-point-row]")?.remove();
  const list = panel?.querySelector("[data-navigation-points-list]");
  if (list && !list.querySelector("[data-navigation-point-row]")) {
    list.innerHTML = `<p class="empty-copy" data-navigation-empty>Point yok; kaydedersen viewer fallback sirayi kullanir.</p>`;
  }
}

function collectNavigationPoints(scope) {
  return [...scope.querySelectorAll("[data-navigation-point-row]")]
    .map((row, index) => {
      const label = row.querySelector("[data-nav-field='label']")?.value.trim() || `Point ${index + 1}`;
      const id = row.querySelector("[data-nav-field='id']")?.value.trim() || label;
      const position = parseNavVector(row.querySelector("[data-nav-field='position']")?.value);
      const target = parseNavVector(row.querySelector("[data-nav-field='target']")?.value);
      if (position) {
        return { id, label, position, target: target || { x: 0, y: 0, z: 0 } };
      }
      const yaw = parseNavNumber(row.querySelector("[data-nav-field='yaw']")?.value, 0);
      const pitch = parseNavNumber(row.querySelector("[data-nav-field='pitch']")?.value, 0);
      const distance = Math.max(0.1, parseNavNumber(row.querySelector("[data-nav-field='distance']")?.value, 6.5));
      return { id, label, yaw, pitch, distance };
    });
}

function parseNavVector(value) {
  if (!value) return null;
  try {
    const vector = JSON.parse(value);
    const x = Number(vector.x);
    const y = Number(vector.y);
    const z = Number(vector.z);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
    return { x, y, z };
  } catch {
    return null;
  }
}

function parseNavNumber(value, fallback = 0) {
  const parsed = Number(String(value ?? "").replace(",", "."));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function formatNavNumber(value, fallback = "") {
  const parsed = Number(value ?? fallback);
  if (!Number.isFinite(parsed)) return "";
  return String(Math.round(parsed * 1000) / 1000);
}

function propertyFieldsTemplate(values, options = {}) {
  const slugReadonly = options.slugReadonly ? "readonly" : "";

  return `
    <input type="hidden" name="agencyLogoUrl" value="${escapeHtml(values.agencyLogoUrl || "")}" />
    <label>
      Baslik
      <input name="title" autocomplete="off" required value="${escapeHtml(values.title || "")}" />
    </label>
    <label>
      Slug
      <input name="slug" autocomplete="off" required ${slugReadonly} value="${escapeHtml(values.slug || "")}" />
    </label>
    <label>
      Emlak firmasi
      <input name="agencyName" autocomplete="organization" required value="${escapeHtml(values.agencyName || "")}" />
    </label>
    <label class="logo-upload-label">
      Logo PNG
      <input name="agencyLogoFile" type="file" accept="image/png,.png" data-logo-file />
      ${logoPreviewTemplate(values.agencyLogoUrl)}
    </label>
    <label>
      Kisa logo (logo yoksa)
      <input name="agencyShortName" autocomplete="off" maxlength="8" value="${escapeHtml(values.agencyShortName || "")}" />
    </label>
    <label>
      Urun markasi
      <input name="productBrandName" autocomplete="off" value="${escapeHtml(values.productBrandName || "Splat Viewer")}" />
    </label>
    <label>
      Oda
      <input name="rooms" autocomplete="off" value="${escapeHtml(values.rooms || "")}" />
    </label>
    <label>
      Metrekare
      <input name="size" autocomplete="off" value="${escapeHtml(values.size || "")}" />
    </label>
    <label>
      Lokasyon
      <input name="district" autocomplete="address-level2" value="${escapeHtml(values.district || "")}" />
    </label>
    <label>
      Fiyat etiketi
      <input name="priceLabel" autocomplete="off" value="${escapeHtml(values.priceLabel || "")}" />
    </label>
    <label>
      Telefon numarasi
      <input name="phoneNumber" type="tel" inputmode="tel" autocomplete="tel" value="${escapeHtml(values.phoneNumber || "")}" placeholder="+90 5xx xxx xx xx" />
    </label>
    <label>
      E-mail
      <input name="email" type="email" autocomplete="email" value="${escapeHtml(values.email || "")}" placeholder="info@example.com" />
    </label>

    <label class="admin-form-wide">
      Aciklama
      <textarea name="description" rows="3" autocomplete="off">${escapeHtml(values.description || "")}</textarea>
    </label>

  `;
}

function logoPreviewTemplate(logoUrl) {
  if (!logoUrl) return `<small>Sadece .png yukle. Logo yoksa kisa logo gorunur.</small>`;
  return `
    <span class="logo-preview">
      <img src="${escapeHtml(logoUrl)}" alt="" />
      <small>Mevcut logo yuklu</small>
    </span>
  `;
}

function viewerEmailForForm(viewer) {
  if (viewer.contact?.email) return viewer.contact.email;
  const href = viewer.contact?.href || "";
  if (!href.startsWith("mailto:")) return "";
  return decodeURIComponent(href.slice("mailto:".length).split("?")[0] || "");
}
function viewerToFormValues(viewer) {
  return {
    title: viewer.title,
    slug: viewer.slug,
    agencyName: viewer.agency.name,
    agencyShortName: viewer.agency.shortName,
    agencyLogoUrl: viewer.agency.logoUrl || "",
    productBrandName: viewer.productBrand.name,
    rooms: viewer.rooms,
    size: viewer.size,
    district: viewer.district,
    priceLabel: viewer.priceLabel,
    description: viewer.description,
    phoneNumber: viewer.contact.phone || "",
    email: viewerEmailForForm(viewer)
  };
}

const propertyFormFields = [
  "title", "slug", "agencyName", "agencyShortName", "agencyLogoUrl", "productBrandName",
  "rooms", "size", "district", "priceLabel", "description", "phoneNumber", "email"
];

// Form degerleri API'ye gitmeden once ortak portfoy semasina ve zorunlu erisim politikasina donusturulur.
function formToPayload(form, { active = true } = {}) {
  const formData = new FormData(form);
  return {
    ...Object.fromEntries(propertyFormFields.map((name) => [name, formData.get(name)])),
    active
  };
}

function toggleLimitPopover(trigger) {
  const cell = trigger.closest("[data-limit-cell]");
  const popover = cell?.querySelector("[data-limit-popover]");
  if (!cell || !popover) return;

  const willOpen = popover.hidden;
  closeLimitPopovers(cell.closest("[data-admin-content]") || document);
  popover.hidden = !willOpen;
  cell.classList.toggle("is-open", willOpen);
  trigger.setAttribute("aria-expanded", String(willOpen));

  if (willOpen) {
    const input = cell.querySelector("[data-limit-input]");
    input?.focus();
    input?.select();
  }
}

function closeLimitPopovers(root = document) {
  root.querySelectorAll("[data-limit-cell]").forEach((cell) => {
    cell.classList.remove("is-open");
    cell.querySelector("[data-limit-popover]")?.setAttribute("hidden", "");
    cell.querySelector("[data-limit-trigger]")?.setAttribute("aria-expanded", "false");
  });
}

function stepLimitValue(cell, delta) {
  if (!cell || !Number.isFinite(delta) || delta === 0) return;
  const input = cell.querySelector("[data-limit-input]");
  if (!input) return;

  const current = input.value.trim() === "" ? 0 : Number(sanitizeLimitValue(input.value) || 0);
  const next = Math.max(0, current + delta);
  setLimitValue(cell, String(next));
}

function setLimitValue(cell, value) {
  if (!cell) return;
  const input = cell.querySelector("[data-limit-input]");
  if (!input) return;
  input.value = sanitizeLimitValue(value);
  updateLimitLabel(cell);
}

function updateLimitLabel(cell) {
  const input = cell?.querySelector("[data-limit-input]");
  const label = cell?.querySelector("[data-limit-label]");
  const note = cell?.querySelector("[data-limit-note]");
  if (!input || !label) return;
  const used = getUsedVisits(cell);
  label.textContent = formatLimitLabel(input.value);
  if (note) note.textContent = formatLimitNote(input.value, used);
  updateLimitStateClass(cell, input.value);
}

function sanitizeLimitValue(value) {
  const digits = String(value ?? "").replace(/\D/g, "").slice(0, 6);
  if (!digits) return "";
  return String(Math.max(0, Number(digits)));
}

function getLimitInfo(viewer) {
  const used = Math.max(0, Number(viewer.metrics?.visits || 0));
  const maxVisits = viewer.access?.maxVisits ?? null;
  const remaining = getRemainingVisitsFromAbsolute(maxVisits, used);
  const remainingValue = remaining === null ? "" : String(remaining);
  return {
    used,
    remainingValue,
    label: formatLimitLabel(remainingValue),
    note: formatLimitNote(remainingValue, used),
    className: getLimitStateClass(remainingValue)
  };
}

function getUsedVisits(cell) {
  return Math.max(0, Number(cell?.dataset.usedVisits || 0));
}

function getRemainingVisitsFromAbsolute(maxVisits, used = 0) {
  const clean = sanitizeLimitValue(maxVisits);
  if (clean === "") return null;
  return Math.max(0, Number(clean) - Math.max(0, Number(used || 0)));
}

function getRemainingVisits(value) {
  const clean = sanitizeLimitValue(value);
  if (clean === "") return null;
  return Math.max(0, Number(clean));
}

function getLimitStateClass(value) {
  const remaining = getRemainingVisits(value);
  if (remaining === null) return "is-unlimited";
  return remaining <= 5 ? "is-low" : "is-limited";
}

function updateLimitStateClass(cell, value) {
  if (!cell) return;
  cell.classList.remove("is-unlimited", "is-limited", "is-low");
  cell.classList.add(getLimitStateClass(value));
}

function formatLimitLabel(value) {
  const remaining = getRemainingVisits(value);
  return remaining === null ? "Limitsiz" : `${remaining} hak kaldÄ±`;
}

function formatLimitNote(value) {
  const remaining = getRemainingVisits(value);
  return remaining === null ? "SÄ±nÄ±rsÄ±z hak" : `Kalan ${remaining} hak`;
}
function isAdminControlBusy(content) {
  const active = document.activeElement;
  if (active?.closest("input, textarea, select, [data-limit-cell]")) return true;
  return Boolean(content?.querySelector("[data-limit-cell].is-open"));
}

function accessPayloadFromRow(row) {
  const limitCell = row.querySelector("[data-limit-cell]");
  const remainingVisitsValue = sanitizeLimitValue(row.querySelector("[data-access-field='maxVisits']")?.value.trim() || "");
  const expiresAtValue = row.querySelector("[data-access-field='expiresAt']")?.value || "";
  const tokenRequired = true;
  const usedVisits = getUsedVisits(limitCell);

  return {
    maxVisits: remainingVisitsValue === "" ? null : usedVisits + Number(remainingVisitsValue),
    expiresAt: expiresAtValue || null,
    tokenRequired
  };
}
function createExperimentComparison(summary) {
  const experiment = summary.experimentSummary || emptyExperimentSummary();
  const viewerGroup = experiment.groups.viewer;
  const controlGroup = experiment.groups.control;
  const section = document.createElement("section");
  const statusLabel = experiment.ready ? "Karsilastirma hazir" : "Veri toplaniyor";
  const difference = experiment.observedDifference;
  section.className = "experiment-comparison";
  section.setAttribute("aria-labelledby", "experiment-comparison-title");
  section.innerHTML = `
    <div class="experiment-comparison-header">
      <div>
        <p class="eyebrow">3D etki olcumu</p>
        <h2 id="experiment-comparison-title">3D / kontrol karsilastirmasi</h2>
      </div>
      <span class="experiment-readiness ${experiment.ready ? "is-ready" : "is-collecting"}">${statusLabel}</span>
    </div>
    <div class="experiment-comparison-scroll">
      <table>
        <thead><tr>
          <th scope="col">Grup</th><th scope="col">Portfoy</th><th scope="col">Goruntuleme</th>
          <th scope="col">Iletisim</th><th scope="col">Fiziksel gezi</th><th scope="col">Teklif</th>
          <th scope="col">Satis</th><th scope="col">Ort. satis suresi</th>
        </tr></thead>
        <tbody>
          ${experimentGroupRowTemplate(viewerGroup, "Otomatik 3D analitigi")}
          ${experimentGroupRowTemplate(controlGroup, "Manuel standart ilan verisi")}
        </tbody>
      </table>
    </div>
    <div class="experiment-result-band ${experiment.ready ? "is-ready" : ""}">
      ${difference ? `
        <span><small>Iletisim orani farki</small><strong>${formatSignedPoints(difference.contactRatePoints)}</strong></span>
        <span><small>Satis orani farki</small><strong>${formatSignedPoints(difference.saleRatePoints)}</strong></span>
        <span><small>3D - kontrol satis suresi</small><strong>${difference.avgSoldDays === null ? "Yetersiz satis" : formatSignedDays(difference.avgSoldDays)}</strong></span>
      ` : `
        <p>Her grupta en az ${experiment.minimums.trackedPortfolios} takipli portfoy ve ${experiment.minimums.views} goruntuleme gerekli. Deneye dahil edilmeyen: ${experiment.unassignedPortfolios}.</p>
      `}
    </div>
  `;
  return section;
}

function experimentGroupRowTemplate(group, sourceLabel) {
  return `
    <tr>
      <th scope="row"><span class="experiment-group-badge is-${group.id}">${escapeHtml(group.label)}</span><small>${escapeHtml(sourceLabel)}</small></th>
      <td><strong>${group.trackedPortfolios}</strong><small>${group.portfolios} atanmis</small></td>
      <td><strong>${group.views}</strong><small>${group.sampleReady ? "ornek yeterli" : "ornek bekleniyor"}</small></td>
      <td><strong>${group.contacts}</strong><small>${formatPercent(group.contactRate)}</small></td>
      <td><strong>${group.physicalViewings}</strong><small>${formatPercent(group.physicalViewingRate)}</small></td>
      <td><strong>${group.offers}</strong><small>${formatPercent(group.offerRate)}</small></td>
      <td><strong>${group.soldPortfolios}</strong><small>${formatPercent(group.saleRate)}</small></td>
      <td><strong>${group.avgSoldDays === null ? "-" : `${group.avgSoldDays} gun`}</strong><small>${group.soldWithDuration} satis</small></td>
    </tr>
  `;
}

function emptyExperimentSummary() {
  const group = (id) => ({
    id,
    label: experimentGroupLabels[id],
    portfolios: 0,
    trackedPortfolios: 0,
    views: 0,
    contacts: 0,
    physicalViewings: 0,
    offers: 0,
    soldPortfolios: 0,
    soldWithDuration: 0,
    avgSoldDays: null,
    contactRate: 0,
    physicalViewingRate: 0,
    offerRate: 0,
    saleRate: 0,
    sampleReady: false
  });
  return {
    ready: false,
    minimums: { trackedPortfolios: 5, views: 20 },
    unassignedPortfolios: 0,
    groups: { viewer: group("viewer"), control: group("control") },
    observedDifference: null
  };
}

function formatPercent(value) {
  return `${Math.round((Number(value) || 0) * 10) / 10}%`;
}

function formatSignedPoints(value) {
  const number = Math.round((Number(value) || 0) * 10) / 10;
  return `${number > 0 ? "+" : ""}${number} puan`;
}

function formatSignedDays(value) {
  const number = Number(value) || 0;
  return `${number > 0 ? "+" : ""}${number} gun`;
}
function createSalesOutcomeReport(summary) {
  const section = document.createElement("section");
  section.className = "sales-outcome-report";
  section.setAttribute("aria-labelledby", "sales-outcome-title");
  section.innerHTML = `
    <div class="sales-outcome-header">
      <div>
        <p class="eyebrow">Satis sonucu</p>
        <h2 id="sales-outcome-title">Portfoy sonuc takibi</h2>
      </div>
      <p>Tum zamanlar - Admin tarafindan kaydedilen sonuclar</p>
    </div>
    <div class="sales-outcome-scroll">
      <table>
        <thead><tr>
          <th scope="col">Portfoy</th><th scope="col">Durum</th><th scope="col">3D oturum</th>
          <th scope="col">Online iletisim</th><th scope="col">Fiziksel gezi</th><th scope="col">Teklif</th><th scope="col">Satis suresi</th>
        </tr></thead>
        <tbody>
          ${summary.viewers.length ? summary.viewers.map(salesOutcomeRowTemplate).join("") : `<tr><td colspan="7" class="sales-outcome-empty">Henuz portfoy yok</td></tr>`}
        </tbody>
      </table>
    </div>
  `;
  return section;
}

function salesOutcomeRowTemplate(viewer) {
  const pipeline = normalizeClientSalesPipeline(viewer.salesPipeline);
  const duration = salesTrackingDuration(pipeline);
  return `
    <tr>
      <th scope="row">
        <a href="${escapeHtml(adminPreviewUrl(viewer))}">${escapeHtml(viewer.title)}</a>
        <small>${escapeHtml(viewer.slug)} / ${escapeHtml(experimentGroupLabels[pipeline.experimentGroup])}</small>
      </th>
      <td>${salesStatusBadgeTemplate(pipeline)}</td>
      <td><strong>${safeSalesCount(viewer.salesMetrics?.onlineSessions)}</strong></td>
      <td><strong>${safeSalesCount(viewer.salesMetrics?.contactedSessions)}</strong></td>
      <td><strong>${pipeline.physicalViewings}</strong></td>
      <td><strong>${pipeline.offers}</strong></td>
      <td><span class="sales-duration"><strong>${escapeHtml(duration.value)}</strong><small>${escapeHtml(duration.detail)}</small></span></td>
    </tr>
  `;
}

function salesStatusBadgeTemplate(pipeline) {
  const price = pipeline.status === "sold" && pipeline.salePrice
    ? `<small>${escapeHtml(pipeline.salePrice)}</small>`
    : "";
  return `<span class="sales-status is-${pipeline.status}">${escapeHtml(salesPipelineStatusLabels[pipeline.status])}</span>${price}`;
}

function salesTrackingDuration(pipeline) {
  const start = dateOnlyUtcMs(pipeline.trackingStartedAt);
  if (start === null) return { value: "-", detail: "Baslangic yok" };

  const isSold = pipeline.status === "sold";
  const end = isSold ? dateOnlyUtcMs(pipeline.soldAt) : Date.now();
  if (end === null || end < start) return { value: "-", detail: "Tarih gecersiz" };
  const days = Math.floor((end - start) / 86_400_000);
  return { value: `${days} gun`, detail: isSold ? "satildi" : "takipte" };
}

function dateOnlyUtcMs(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ""));
  if (!match) return null;
  const time = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const date = new Date(time);
  return date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() === Number(match[2]) - 1
    && date.getUTCDate() === Number(match[3])
    ? time
    : null;
}
function createPortfolioPerformance(summary, analyticsFilter) {
  const performance = summary.viewers.map(viewerPerformance).sort(compareViewerPerformance);
  const section = document.createElement("section");
  section.className = "portfolio-performance";
  section.setAttribute("aria-labelledby", "portfolio-performance-title");
  section.innerHTML = `
    <div class="portfolio-performance-header">
      <div>
        <p class="eyebrow">Portfoy performansi</p>
        <h2 id="portfolio-performance-title">Donusum karsilastirmasi</h2>
      </div>
      <p>${escapeHtml(analyticsFilterLabel(analyticsFilter))} - Benzersiz anonim oturumlar</p>
    </div>
    <div class="portfolio-performance-scroll">
      <table>
        <thead><tr>
          <th scope="col">Portfoy</th><th scope="col">Oturum</th><th scope="col">Etkilesim</th>
          <th scope="col">Yuksek niyet</th><th scope="col">Iletisim</th><th scope="col">Paylasim</th><th scope="col">Ort. sure</th>
        </tr></thead>
        <tbody>
          ${performance.length ? performance.map(portfolioPerformanceRowTemplate).join("") : `<tr><td colspan="7" class="portfolio-performance-empty">Henuz portfoy yok</td></tr>`}
        </tbody>
      </table>
    </div>
  `;
  return section;
}

function viewerPerformance(viewer) {
  const funnel = viewer.analytics?.funnel || {};
  const sessions = Math.max(0, Number(funnel.sessions ?? viewer.analytics?.uniqueSessions) || 0);
  return {
    viewer,
    sessions,
    engaged: Math.max(0, Number(funnel.engaged) || 0),
    highIntent: Math.max(0, Number(viewer.analytics?.intentSignals?.high) || 0),
    contacted: Math.max(0, Number(funnel.contacted) || 0),
    shared: Math.max(0, Number(funnel.shared) || 0),
    averageSeconds: Math.max(0, Number(viewer.metrics?.avgEngagedSeconds) || 0)
  };
}

function compareViewerPerformance(a, b) {
  return analyticsRatio(b.contacted, b.sessions) - analyticsRatio(a.contacted, a.sessions)
    || analyticsRatio(b.highIntent, b.sessions) - analyticsRatio(a.highIntent, a.sessions)
    || analyticsRatio(b.engaged, b.sessions) - analyticsRatio(a.engaged, a.sessions)
    || b.sessions - a.sessions;
}

function portfolioPerformanceRowTemplate(item) {
  const { viewer, sessions } = item;
  const sampleStatus = sessions === 0
    ? `<span class="sample-status is-empty">Veri yok</span>`
    : sessions < 5
      ? `<span class="sample-status is-low" title="Bu oran az sayida oturuma dayaniyor.">Az ornek</span>`
      : "";
  return `
    <tr>
      <th scope="row">
        <a href="${escapeHtml(adminPreviewUrl(viewer))}">${escapeHtml(viewer.title)}</a>
        <small>${escapeHtml(viewer.slug)}</small>
        ${sampleStatus}
      </th>
      <td><strong class="performance-session-count">${sessions}</strong></td>
      <td>${performanceMetricTemplate(item.engaged, sessions)}</td>
      <td>${performanceMetricTemplate(item.highIntent, sessions)}</td>
      <td>${performanceMetricTemplate(item.contacted, sessions)}</td>
      <td>${performanceMetricTemplate(item.shared, sessions)}</td>
      <td><strong>${formatAnalyticsDuration(item.averageSeconds)}</strong></td>
    </tr>
  `;
}

function performanceMetricTemplate(value, total) {
  const percent = analyticsPercent(value, total);
  return `
    <span class="performance-value"><strong>${value}</strong><small>${percent}%</small></span>
    <span class="performance-track" aria-hidden="true"><i style="width: ${percent}%"></i></span>
  `;
}

function analyticsRatio(value, total) {
  return total > 0 ? value / total : 0;
}

function analyticsPercent(value, total) {
  return Math.min(100, Math.round(analyticsRatio(Math.max(0, Number(value) || 0), Math.max(0, Number(total) || 0)) * 100));
}

function conversionFunnelTemplate(values = {}) {
  const sessions = Math.max(0, Number(values.sessions) || 0);
  const stages = [
    ["Oturum", sessions],
    ["Etkilesim", values.engaged],
    ["Bilgi paneli", values.infoViewed],
    ["Iletisim secimi", values.contactOpened],
    ["Iletisim tiklamasi", values.contacted]
  ];
  return `
    <div class="conversion-funnel">
      <div class="conversion-funnel-header">
        <strong>Donusum hunisi</strong>
        <small>Ayni anonim oturum her asamada en fazla bir kez sayilir.</small>
      </div>
      <ol>
        ${stages.map(([label, rawValue]) => {
          const value = Math.max(0, Number(rawValue) || 0);
          const percent = analyticsPercent(value, sessions);
          return `
            <li>
              <small>${escapeHtml(label)}</small>
              <span><strong>${value}</strong><b>${percent}%</b></span>
              <i aria-hidden="true"><span style="width: ${percent}%"></span></i>
            </li>
          `;
        }).join("")}
      </ol>
    </div>
  `;
}

function analyticsTile(label, value) {
  return `<span><small>${escapeHtml(label)}</small><strong>${escapeHtml(value)}</strong></span>`;
}

function breakdownTemplate(entries, emptyText) {
  if (!entries.length) return `<p class="empty-copy">${escapeHtml(emptyText)}</p>`;
  return `<ul>${entries.map(([label, count]) => `<li><span>${escapeHtml(label)}</span><strong>${Number(count) || 0}</strong></li>`).join("")}</ul>`;
}

function eventBreakdownTemplate(types = {}) {
  return breakdownTemplate(Object.entries(types).sort((a, b) => b[1] - a[1]).slice(0, 8), "Henuz event yok");
}

function intentBreakdownTemplate(values = {}) {
  const levels = [
    ["high", "Yuksek", "is-high"],
    ["medium", "Orta", "is-medium"],
    ["low", "Kesif", "is-low"]
  ];
  const total = levels.reduce((sum, [key]) => sum + (Number(values[key]) || 0), 0);
  if (!total) return `<p class="empty-copy">Henuz oturum sinyali yok</p>`;

  return `<ul class="intent-profile-list">${levels.map(([key, label, className]) => {
    const count = Number(values[key]) || 0;
    const percent = Math.round(count / total * 100);
    return `<li><span><i class="${className}"></i>${label}</span><strong>${count}<small>${percent}%</small></strong></li>`;
  }).join("")}</ul>`;
}

function analyticsMapBreakdownTemplate(values = {}, labels = {}, emptyText = "Henuz veri yok") {
  const entries = Object.entries(values).sort((a, b) => b[1] - a[1]).map(([key, count]) => [labels[key] || key, count]);
  return breakdownTemplate(entries, emptyText);
}

function rankedBreakdownTemplate(items = [], emptyText = "Henuz veri yok") {
  return breakdownTemplate(items.map((item) => [item.label, item.count]), emptyText);
}

function navigationPointBreakdownTemplate(viewer) {
  const points = Array.isArray(viewer.navigationPoints) ? viewer.navigationPoints : [];
  if (!points.length) return rankedBreakdownTemplate(viewer.analytics.topNavigationPoints, "Henuz point gecisi yok");

  const counts = new Map((viewer.analytics.topNavigationPoints || []).map((item) => [item.label, item.count]));
  const dwell = viewer.analytics.navigationPointDwell || {};
  return `<ul class="point-analytics-list">${points.map((point) => {
    const label = point.label || point.id || "Point";
    const pointDwell = dwell[label] || {};
    const views = Number(counts.get(label) || pointDwell.views || 0);
    const measuredViews = Number(pointDwell.measuredViews || 0);
    const measurementInfo = measuredViews === views ? "" : ` / ${measuredViews} sure olcumu`;
    const total = formatAnalyticsDuration(pointDwell.totalSeconds);
    const average = formatAnalyticsDuration(pointDwell.averageSeconds);
    return `<li><span>${escapeHtml(label)}<small>${views} goruntuleme${measurementInfo}</small></span><span class="point-duration"><strong>${total}</strong><small>${average} ort.</small></span></li>`;
  }).join("")}</ul>`;
}

function formatAnalyticsDuration(seconds) {
  const value = Math.max(0, Math.round(Number(seconds) || 0));
  if (value < 60) return `${value}s`;
  const minutes = Math.floor(value / 60);
  const remainder = value % 60;
  if (minutes < 60) return `${minutes}dk ${remainder}s`;
  return `${Math.floor(minutes / 60)}sa ${minutes % 60}dk`;
}
function metricCard(label, value) {
  const card = document.createElement("article");
  card.className = "metric-card";
  card.innerHTML = `<span>${label}</span><strong>${value}</strong>`;
  return card;
}

function toLocalDatetimeInput(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const offsetMs = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

function viewerAssetLabel(viewer) {
  const source = viewer.viewer?.source || viewer.asset?.source || "";
  if (!source) return "dosya yuklenmedi";
  return decodeURIComponent(source.split("/").filter(Boolean).pop() || source);
}

function splatUploadMessage(asset, fallback) {
  const status = asset?.optimization?.status;
  if (status === "optimized") return "PLY yuklendi ve hizli SOG formatina optimize edildi";
  if (status === "fallback") return "PLY yuklendi; optimizasyon tamamlanamadi, PLY ile devam ediliyor";
  if (status === "native") return "SOG dosyasi yuklendi";
  return fallback;
}
function flashElement(target, className, timerKey) {
  if (!target) return;
  window.clearTimeout(target[timerKey]);
  target.classList.remove(className);
  void target.offsetWidth;
  target.classList.add(className);
  target[timerKey] = window.setTimeout(() => target.classList.remove(className), 650);
}

function flashSavedAccessControls(row) {
  [row?.querySelector("[data-limit-trigger]"), row?.querySelector("[data-access-field='expiresAt']")]
    .forEach((target) => flashElement(target, "is-access-saved", "_accessFlashTimer"));
}

function flashCopiedToken(row) {
  flashElement(row?.querySelector(".token-cell small"), "is-token-copied", "_copyFlashTimer");
}
async function copyTextToClipboard(value) {
  const text = String(value ?? "");
  if (!text) return false;

  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below handles browsers that block async clipboard writes.
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  document.body.appendChild(textarea);
  textarea.focus();
  textarea.select();

  try {
    return document.execCommand?.("copy") ?? false;
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}
function tokenPreview(value) {
  if (!value) return "tokensiz";
  return `${value.slice(0, 6)}...${value.slice(-4)}`;
}

function selected(value, target) {
  return value === target ? "selected" : "";
}

const dateTimeFormatter = new Intl.DateTimeFormat("tr-TR", { dateStyle: "short", timeStyle: "short" });

function formatDateTime(value) {
  return value ? dateTimeFormatter.format(new Date(value)) : "-";
}

function cssEscape(value) {
  if (window.CSS?.escape) return window.CSS.escape(value);
  return String(value).replaceAll('"', '\\"');
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
