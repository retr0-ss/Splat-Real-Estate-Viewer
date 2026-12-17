(function () {
  "use strict";

  var ENGINE_URL = "/downloads/viewer/playcanvas.js";
  var enginePromise = null;

  function loadScript(src) {
    return new Promise(function (resolve, reject) {
      if (window.pc && src === ENGINE_URL) {
        resolve();
        return;
      }

      var existing = document.querySelector('script[src="' + src + '"]');
      if (existing) {
        existing.addEventListener("load", resolve, { once: true });
        existing.addEventListener("error", function () {
          reject(new Error("Engine yuklenemedi: " + src));
        }, { once: true });
        return;
      }

      var script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = resolve;
      script.onerror = function () {
        reject(new Error("Engine yuklenemedi: " + src));
      };
      document.head.appendChild(script);
    });
  }

  function ensureEngine() {
    if (window.pc) return Promise.resolve();
    if (!enginePromise) enginePromise = loadScript(ENGINE_URL);
    return enginePromise.then(function () {
      if (!window.pc) throw new Error("PlayCanvas runtime hazir degil.");
    });
  }

  function resolveSource(source) {
    if (!source) return "";
    return new URL(source, window.location.origin).toString();
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function createRuntimeProfile(settings) {
    var requested = String(settings.quality || "adaptive").trim().toLowerCase();
    var memory = Number(navigator.deviceMemory);
    var cores = Number(navigator.hardwareConcurrency);
    var saveData = Boolean(navigator.connection && navigator.connection.saveData);
    var compactViewport = Math.min(window.innerWidth || 0, window.innerHeight || 0) <= 700;
    var profile = "standard";
    var maxPixelRatio = 1;

    if (requested === "low") {
      profile = "low";
      maxPixelRatio = 0.72;
    } else if (requested === "medium" || requested === "balanced") {
      profile = "balanced";
      maxPixelRatio = 0.88;
    } else if (requested === "high") {
      profile = "high";
    } else {
      var constrained = saveData || (Number.isFinite(memory) && memory <= 4) || (Number.isFinite(cores) && cores <= 2);
      var compact = compactViewport && (
        (Number.isFinite(memory) && memory <= 6) ||
        (Number.isFinite(cores) && cores <= 4)
      );
      if (constrained) {
        profile = "adaptive-low";
        maxPixelRatio = 0.75;
      } else if (compact) {
        profile = "adaptive-balanced";
        maxPixelRatio = 0.88;
      } else {
        profile = "adaptive-standard";
      }
    }

    return {
      requestedQuality: requested,
      qualityProfile: profile,
      maxPixelRatio: maxPixelRatio,
      deviceMemoryGb: Number.isFinite(memory) ? memory : null,
      hardwareConcurrency: Number.isFinite(cores) ? cores : null,
      saveData: saveData
    };
  }

  function createLoadingScreen() {
    var root = document.createElement("div");
    root.className = "splat-load-screen";
    root.setAttribute("aria-live", "polite");
    root.innerHTML =
      '<div class="splat-load-backdrop"></div>' +
      '<div class="splat-load-grain"></div>' +
      '<div class="splat-load-progress">' +
        '<strong class="splat-load-percent"></strong>' +
        '<div class="splat-load-track"><div class="splat-load-fill"></div></div>' +
        '<span class="splat-load-caption"></span>' +
      '</div>';

    var percent = root.querySelector(".splat-load-percent");
    var fill = root.querySelector(".splat-load-fill");
    var caption = root.querySelector(".splat-load-caption");
    var current = 0;
    var fadeTimer = 0;

    function setProgress(value) {
      if (!Number.isFinite(value)) return;
      current = Math.max(current, clamp(value, 0, 100));
      var rounded = Math.round(current);
      percent.textContent = rounded + "%";
      fill.style.width = rounded + "%";
    }

    function setLabel(value) {
      caption.textContent = value || "";
    }

    function complete() {
      setProgress(100);
      setLabel("Splat hazir");
      window.clearTimeout(fadeTimer);
      fadeTimer = window.setTimeout(function () {
        root.classList.add("is-complete");
        window.setTimeout(function () { root.remove(); }, 560);
      }, 260);
    }

    function fail(message) {
      window.clearTimeout(fadeTimer);
      root.classList.add("is-error");
      setLabel(message || "Splat acilamadi");
      percent.textContent = "!";
    }

    setProgress(1);
    setLabel("Splat yukleniyor");
    return { root: root, setProgress: setProgress, setLabel: setLabel, complete: complete, fail: fail };
  }
  function fileNameFromSource(source) {
    try {
      var url = new URL(source, window.location.origin);
      return decodeURIComponent(url.pathname.split("/").pop() || "splat.ply");
    } catch (error) {
      return "splat.ply";
    }
  }

  function loadGsplatAsset(app, pc, source, onProgress, callback) {
    var filename = fileNameFromSource(source);
    var asset = new pc.Asset(filename, "gsplat", {
      url: source,
      filename: filename
    });

    asset.on("progress", function (loaded, total) {
      if (Number.isFinite(total) && total > 0) {
        onProgress(8 + (loaded / total) * 84);
      }
    });

    asset.once("load", function (loadedAsset) {
      callback(null, loadedAsset);
    });

    asset.once("error", function (err) {
      callback(err || new Error("Splat asset yuklenemedi."), asset);
    });

    app.assets.add(asset);
    app.assets.load(asset);
  }

  function applyRuntimeStyles(container, canvas, loading) {
    container.classList.add("splat-runtime-stage");
    canvas.className = "viewer-canvas splat-runtime-canvas";
    loading.root.setAttribute("aria-live", "polite");
  }
  function makeBounds(min, max) {
    var half = {
      x: Math.max(0, (max.x - min.x) * 0.5),
      y: Math.max(0, (max.y - min.y) * 0.5),
      z: Math.max(0, (max.z - min.z) * 0.5)
    };
    var radius = Math.sqrt(half.x * half.x + half.y * half.y + half.z * half.z);
    if (!Number.isFinite(radius) || radius <= 0) return null;
    return {
      center: { x: (min.x + max.x) * 0.5, y: (min.y + max.y) * 0.5, z: (min.z + max.z) * 0.5 },
      half: half,
      min: min,
      max: max,
      radius: radius
    };
  }

  function extractAabb(resource) {
    var aabb = resource && resource.aabb;
    if (!aabb || !aabb.center || !aabb.halfExtents) return null;
    var center = aabb.center;
    var half = aabb.halfExtents;
    var full = makeBounds(
      { x: Number(center.x) - Math.abs(Number(half.x)), y: Number(center.y) - Math.abs(Number(half.y)), z: Number(center.z) - Math.abs(Number(half.z)) },
      { x: Number(center.x) + Math.abs(Number(half.x)), y: Number(center.y) + Math.abs(Number(half.y)), z: Number(center.z) + Math.abs(Number(half.z)) }
    );
    var centers = resource.centers;
    var count = centers && Math.floor(centers.length / 3);
    if (!full || !count || count < 64) return full;

    var sampleCount = Math.min(count, 16384);
    var axes = [new Float32Array(sampleCount), new Float32Array(sampleCount), new Float32Array(sampleCount)];
    var valid = 0;
    for (var i = 0; i < sampleCount; i += 1) {
      var index = Math.floor(i * (count - 1) / (sampleCount - 1)) * 3;
      var x = Number(centers[index]);
      var y = Number(centers[index + 1]);
      var z = Number(centers[index + 2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) continue;
      axes[0][valid] = x;
      axes[1][valid] = y;
      axes[2][valid] = z;
      valid += 1;
    }
    if (valid < 64) return full;

    axes = axes.map(function (axis) { return axis.slice(0, valid).sort(); });
    var trim = valid >= 1000 ? Math.floor(valid * 0.001) : 0;
    var top = valid - trim - 1;
    var robust = makeBounds(
      { x: axes[0][trim], y: axes[1][trim], z: axes[2][trim] },
      { x: axes[0][top], y: axes[1][top], z: axes[2][top] }
    );
    if (!robust) return full;
    robust.clipRadius = full.radius;
    return robust;
  }

  function mount(container, options) {
    options = options || {};
    var source = resolveSource(options.source);
    var settings = options.settings || {};
    var runtimeProfile = createRuntimeProfile(settings);
    var hotspots = Array.isArray(options.hotspots) ? options.hotspots : [];
    var navigationPoints = Array.isArray(options.navigationPoints) ? options.navigationPoints : [];

    container.replaceChildren();

    if (!source) {
      return Promise.reject(new Error("Splat kaynak dosyasi bulunamadi."));
    }

    return ensureEngine().then(function () {
      var pc = window.pc;
      var canvas = document.createElement("canvas");
      var loading = createLoadingScreen();
      applyRuntimeStyles(container, canvas, loading);
      container.append(canvas, loading.root);

      var app = new pc.Application(canvas, {
        mouse: new pc.Mouse(canvas),
        touch: pc.TouchDevice ? new pc.TouchDevice(canvas) : null,
        keyboard: new pc.Keyboard(window),
        graphicsDeviceOptions: {
          antialias: false,
          alpha: false,
          powerPreference: "high-performance"
        }
      });

      app.graphicsDevice.maxPixelRatio = runtimeProfile.maxPixelRatio;
      container.dataset.qualityProfile = runtimeProfile.qualityProfile;
      container.dataset.maxPixelRatio = String(runtimeProfile.maxPixelRatio);
      app.setCanvasFillMode(pc.FILLMODE_NONE);
      app.setCanvasResolution(pc.RESOLUTION_AUTO);
      app.scene.gammaCorrection = pc.GAMMA_SRGB;
      app.scene.toneMapping = pc.TONEMAP_ACES;
      app.scene.ambientLight = new pc.Color(1, 1, 1);

      var camera = new pc.Entity("camera");
      camera.addComponent("camera", {
        clearColor: new pc.Color(0.02, 0.022, 0.026),
        fov: 58,
        nearClip: 0.01,
        farClip: 5000
      });
      app.root.addChild(camera);

      var splat = new pc.Entity("splat");
      app.root.addChild(splat);

      var target = { x: 0, y: 0, z: 0 };
      var yaw = -0.25;
      var pitch = 0.12;
      var droneYaw = yaw;
      var dronePitch = pitch;
      var distance = 4;
      var minDistance = 0.1;
      var maxDistance = 1000;
      var navigationMode = "drone";
      var walkPosition = { x: 0, y: 0, z: 0 };
      var walkKeys = new Set();
      var sceneBounds = null;
      var stepPoints = [];
      var stepIndex = 0;
      var dragging = false;
      var lastX = 0;
      var lastY = 0;
      var destroyed = false;
      var resizeObserver = null;
      var lastCameraPosition = { x: 0, y: 0, z: 0 };
      var lastLookTarget = { x: 0, y: 0, z: 0 };

      function requestRender() {
        if (!destroyed) app.renderNextFrame = true;
      }

      function resize() {
        if (destroyed) return;
        var width = Math.max(1, container.clientWidth || window.innerWidth || 1);
        var height = Math.max(1, container.clientHeight || window.innerHeight || 1);
        app.resizeCanvas(width, height);
        container.dataset.renderSize = canvas.width + "x" + canvas.height;
        requestRender();
      }

      function onVisibilityChange() {
        if (destroyed) return;
        app.autoRender = document.visibilityState !== "hidden";
        container.dataset.renderPaused = String(!app.autoRender);
        if (app.autoRender) {
          app.renderNextFrame = true;
          resize();
        } else {
          walkKeys.clear();
        }
      }

      function copyPoint(point) {
        return { x: point.x, y: point.y, z: point.z };
      }

      function directionFromAngles() {
        var cp = Math.cos(pitch);
        return {
          x: Math.sin(yaw) * cp,
          y: Math.sin(pitch),
          z: Math.cos(yaw) * cp
        };
      }

      function horizontalForward() {
        return { x: Math.sin(yaw), z: Math.cos(yaw) };
      }

      function horizontalRight() {
        return { x: Math.cos(yaw), z: -Math.sin(yaw) };
      }

      function eyeHeight(bounds) {
        if (!bounds) return 1.4;
        return clamp(bounds.half.y * 0.95, 0.65, 1.8);
      }

      function walkLevel(bounds) {
        if (!bounds) return target.y + 1.4;
        return clamp(bounds.min.y + eyeHeight(bounds), bounds.min.y, bounds.max.y);
      }

      function navigationSpeed() {
        if (!sceneBounds) return 2.2;
        return clamp(sceneBounds.radius * 0.75, 0.8, 7);
      }

      function clampToBounds(position) {
        if (!sceneBounds) return copyPoint(position);
        var pad = Math.max(sceneBounds.radius * 0.04, 0.04);
        var minY = walkLevel(sceneBounds);
        var maxY = Math.max(minY + 0.01, sceneBounds.max.y + pad);
        return {
          x: clamp(position.x, sceneBounds.min.x - pad, sceneBounds.max.x + pad),
          y: clamp(position.y, minY, maxY),
          z: clamp(position.z, sceneBounds.min.z - pad, sceneBounds.max.z + pad)
        };
      }

      function lookAtPointFrom(position, point) {
        var dx = point.x - position.x;
        var dy = point.y - position.y;
        var dz = point.z - position.z;
        var flat = Math.sqrt(dx * dx + dz * dz) || 0.0001;
        yaw = Math.atan2(dx, dz);
        pitch = clamp(Math.atan2(dy, flat), -1.15, 1.15);
      }

      function roundPoint(point) {
        return {
          x: Math.round(Number(point.x || 0) * 1000) / 1000,
          y: Math.round(Number(point.y || 0) * 1000) / 1000,
          z: Math.round(Number(point.z || 0) * 1000) / 1000
        };
      }

      function updatePoseDataset(position, lookTarget) {
        lastCameraPosition = roundPoint(position);
        lastLookTarget = roundPoint(lookTarget || target);
        container.dataset.cameraPose = [lastCameraPosition.x, lastCameraPosition.y, lastCameraPosition.z].map(function (value) {
          return value.toFixed(3);
        }).join(",");
        container.dataset.cameraTarget = [lastLookTarget.x, lastLookTarget.y, lastLookTarget.z].map(function (value) {
          return value.toFixed(3);
        }).join(",");
      }

      function updateDroneCamera() {
        var cp = Math.cos(pitch);
        var position = {
          x: target.x + distance * Math.sin(yaw) * cp,
          y: target.y + distance * Math.sin(pitch),
          z: target.z + distance * Math.cos(yaw) * cp
        };

        camera.setPosition(position.x, position.y, position.z);
        camera.lookAt(target.x, target.y, target.z);
        updatePoseDataset(position, target);
      }

      function updateHumanCamera() {
        var direction = directionFromAngles();
        var lookTarget = {
          x: walkPosition.x + direction.x,
          y: walkPosition.y + direction.y,
          z: walkPosition.z + direction.z
        };
        camera.setPosition(walkPosition.x, walkPosition.y, walkPosition.z);
        camera.lookAt(lookTarget.x, lookTarget.y, lookTarget.z);
        updatePoseDataset(walkPosition, lookTarget);
      }

      function updateStepCamera() {
        if (stepPoints.length) {
          var point = stepPoints[stepIndex];
          walkPosition = copyPoint(point.position || point);
          container.dataset.stepIndex = String(stepIndex + 1);
          container.dataset.stepPoint = point.label || point.id || "";
        }
        updateHumanCamera();
      }

      function updateCamera() {
        container.dataset.navigationMode = navigationMode;
        if (navigationMode === "human") updateHumanCamera();
        else if (navigationMode === "step") updateStepCamera();
        else updateDroneCamera();
        requestRender();
      }

      function makeStepPoint(raw, position, pointTarget, options) {
        options = options || {};
        return {
          id: String(raw.id || raw.label || "point"),
          label: String(raw.label || raw.id || "Point"),
          position: options.keepPosition ? copyPoint(position) : clampToBounds(position),
          target: pointTarget ? copyPoint(pointTarget) : copyPoint(target)
        };
      }

      function vectorFromObject(value) {
        if (!value || typeof value !== "object") return null;
        var x = Number(value.x);
        var y = Number(value.y);
        var z = Number(value.z);
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
        return { x: x, y: y, z: z };
      }

      function pointFromOrbit(raw, bounds) {
        var hotYaw = Number(raw.yaw);
        var hotPitch = Number.isFinite(Number(raw.pitch)) ? clamp(Number(raw.pitch), -0.9, 0.9) : 0;
        var hotDistance = Number(raw.distance);
        if (!Number.isFinite(hotYaw) || !Number.isFinite(hotDistance) || hotDistance <= 0) return null;
        var cp = Math.cos(hotPitch);
        return makeStepPoint(raw, {
          x: bounds.center.x + hotDistance * Math.sin(hotYaw) * cp,
          y: bounds.center.y + hotDistance * Math.sin(hotPitch),
          z: bounds.center.z + hotDistance * Math.cos(hotYaw) * cp
        }, bounds.center, { keepPosition: true });
      }

      function pointFromConfigured(raw, bounds) {
        var position = vectorFromObject(raw.position);
        if (position) return makeStepPoint(raw, position, vectorFromObject(raw.target) || bounds.center, { keepPosition: true });
        return pointFromOrbit(raw, bounds);
      }

      function setupNavigationPoints(bounds) {
        if (!bounds) {
          stepPoints = [];
          return;
        }

        var configuredPoints = navigationPoints
          .map(function (point) { return pointFromConfigured(point, bounds); })
          .filter(Boolean);

        if (configuredPoints.length) {
          stepPoints = configuredPoints;
          stepIndex = clamp(stepIndex, 0, Math.max(0, stepPoints.length - 1));
          container.dataset.stepCount = String(stepPoints.length);
          return;
        }

        var center = bounds.center;
        var y = walkLevel(bounds);
        var walkTarget = { x: center.x, y: y, z: center.z };
        var spreadX = Math.max(bounds.half.x * 0.38, bounds.radius * 0.18, 0.35);
        var spreadZ = Math.max(bounds.half.z * 0.38, bounds.radius * 0.18, 0.35);
        var points = [
          makeStepPoint({ id: "front", label: "Front" }, { x: center.x, y: y, z: center.z + spreadZ }, walkTarget),
          makeStepPoint({ id: "right", label: "Right" }, { x: center.x + spreadX, y: y, z: center.z }, walkTarget),
          makeStepPoint({ id: "back", label: "Back" }, { x: center.x, y: y, z: center.z - spreadZ }, walkTarget),
          makeStepPoint({ id: "left", label: "Left" }, { x: center.x - spreadX, y: y, z: center.z }, walkTarget),
          makeStepPoint({ id: "center", label: "Center" }, { x: center.x, y: y, z: center.z }, walkTarget)
        ];

        hotspots.forEach(function (hotspot) {
          var point = pointFromOrbit(hotspot, bounds);
          if (point) points.push(point);
        });

        stepPoints = points;
        stepIndex = clamp(stepIndex, 0, Math.max(0, stepPoints.length - 1));
        container.dataset.stepCount = String(stepPoints.length);
      }

      function applyStepPoint(index, shouldLook, source) {
        var point = stepPoints[index];
        if (!point) return null;
        walkPosition = copyPoint(point.position || point);
        if (shouldLook) lookAtPointFrom(walkPosition, point.target || target);
        container.dataset.stepSource = source || "runtime";
        container.dataset.stepIndex = String(index + 1);
        container.dataset.stepId = point.id || "";
        container.dataset.stepPoint = point.label || point.id || "";
        return point;
      }

      function publicStepPoint(point) {
        if (!point) return null;
        return {
          id: point.id,
          label: point.label,
          index: stepIndex + 1,
          count: stepPoints.length
        };
      }

      function resetWalkPosition(bounds) {
        if (bounds) {
          walkPosition = clampToBounds({
            x: bounds.center.x,
            y: walkLevel(bounds),
            z: bounds.center.z + Math.max(bounds.half.z * 0.55, bounds.radius * 0.24, 0.45)
          });
        } else if (stepPoints.length) {
          applyStepPoint(stepIndex, true);
        } else {
          walkPosition = { x: target.x, y: target.y + 1.4, z: target.z + 1.8 };
        }
        lookAtPointFrom(walkPosition, { x: target.x, y: walkPosition.y, z: target.z });
      }

      function moveWalk(forwardAmount, strafeAmount, amount) {
        var forward = horizontalForward();
        var right = horizontalRight();
        walkPosition = clampToBounds({
          x: walkPosition.x + (forward.x * forwardAmount + right.x * strafeAmount) * amount,
          y: walkPosition.y,
          z: walkPosition.z + (forward.z * forwardAmount + right.z * strafeAmount) * amount
        });
        updateCamera();
      }

      function setNavigationMode(mode) {
        if (["drone", "human", "step"].indexOf(mode) === -1) mode = "drone";
        var changed = navigationMode !== mode;
        if (changed && navigationMode === "drone") {
          droneYaw = yaw;
          dronePitch = pitch;
        }
        navigationMode = mode;
        walkKeys.clear();
        container.dataset.navigationMode = navigationMode;

        if (navigationMode === "drone" && changed) {
          yaw = droneYaw;
          pitch = dronePitch;
        } else if (navigationMode === "human" && changed) {
          resetWalkPosition(sceneBounds);
        }

        if (navigationMode === "step") {
          if (!stepPoints.length && sceneBounds) setupNavigationPoints(sceneBounds);
          if (stepPoints.length && changed) applyStepPoint(stepIndex, true, "mode");
        }

        updateCamera();
        return publicStepPoint(stepPoints[stepIndex]);
      }

      function stepNavigation(delta, source) {
        if (!stepPoints.length && sceneBounds) setupNavigationPoints(sceneBounds);
        if (!stepPoints.length) return null;
        if (navigationMode === "drone") {
          droneYaw = yaw;
          dronePitch = pitch;
        }
        navigationMode = "step";
        walkKeys.clear();
        stepIndex = (stepIndex + (Number(delta) || 1)) % stepPoints.length;
        if (stepIndex < 0) stepIndex += stepPoints.length;
        var point = applyStepPoint(stepIndex, true, source);
        updateCamera();
        return publicStepPoint(point);
      }

      function getRuntimeProfile() {
        return {
          requestedQuality: runtimeProfile.requestedQuality,
          qualityProfile: runtimeProfile.qualityProfile,
          maxPixelRatio: runtimeProfile.maxPixelRatio,
          actualPixelRatio: Math.round((canvas.width / Math.max(1, canvas.clientWidth || container.clientWidth || 1)) * 100) / 100,
          canvasWidth: canvas.width,
          canvasHeight: canvas.height,
          deviceMemoryGb: runtimeProfile.deviceMemoryGb,
          hardwareConcurrency: runtimeProfile.hardwareConcurrency,
          saveData: runtimeProfile.saveData
        };
      }

      function getCameraPoint() {
        return {
          mode: navigationMode,
          position: roundPoint(lastCameraPosition),
          target: roundPoint(lastLookTarget),
          yaw: Math.round(yaw * 1000) / 1000,
          pitch: Math.round(pitch * 1000) / 1000,
          distance: Math.round(distance * 1000) / 1000
        };
      }

      function setNavigationPoints(points) {
        navigationPoints = Array.isArray(points) ? points : [];
        if (sceneBounds) setupNavigationPoints(sceneBounds);
        stepIndex = clamp(stepIndex, 0, Math.max(0, stepPoints.length - 1));
        updateCamera();
      }

      function fitToResource(resource) {
        var bounds = extractAabb(resource);
        if (!bounds) {
          updateCamera();
          return;
        }

        sceneBounds = bounds;
        target = bounds.center;
        var verticalFov = camera.camera.fov * Math.PI / 180;
        var aspect = Math.max(0.25, (container.clientWidth || 1) / (container.clientHeight || 1));
        var horizontalFov = 2 * Math.atan(Math.tan(verticalFov * 0.5) * aspect);
        distance = clamp(bounds.radius * 1.12 / Math.sin(Math.min(verticalFov, horizontalFov) * 0.5), 0.6, 1200);
        minDistance = Math.max(bounds.radius * 0.08, 0.03);
        maxDistance = Math.max(bounds.radius * 16, distance * 3, 4);
        camera.camera.nearClip = Math.max(bounds.radius / 2000, 0.001);
        camera.camera.farClip = Math.max((bounds.clipRadius || bounds.radius) * 30, 100);
        setupNavigationPoints(bounds);
        updateCamera();
      }

      function setHotspotPose(id) {
        var hotspot = hotspots.find(function (item) { return item.id === id; });
        if (!hotspot) return;
        if (Number.isFinite(Number(hotspot.yaw))) yaw = Number(hotspot.yaw);
        if (Number.isFinite(Number(hotspot.pitch))) pitch = clamp(Number(hotspot.pitch), -1.35, 1.35);
        if (Number.isFinite(Number(hotspot.distance))) distance = clamp(Number(hotspot.distance), minDistance, maxDistance);
        updateCamera();
      }

      function onPointerDown(event) {
        dragging = true;
        lastX = event.clientX;
        lastY = event.clientY;
        canvas.setPointerCapture?.(event.pointerId);
      }

      function onPointerMove(event) {
        if (!dragging) return;
        var dx = event.clientX - lastX;
        var dy = event.clientY - lastY;
        lastX = event.clientX;
        lastY = event.clientY;
        yaw -= dx * 0.006;
        pitch = clamp(pitch - dy * 0.006, -1.35, 1.35);
        updateCamera();
      }

      function onPointerUp(event) {
        dragging = false;
        canvas.releasePointerCapture?.(event.pointerId);
      }

      function onWheel(event) {
        event.preventDefault();
        if (navigationMode === "human") {
          moveWalk(event.deltaY < 0 ? 1 : -1, 0, navigationSpeed() * 0.12);
          return;
        }
        if (navigationMode === "step") {
          stepNavigation(event.deltaY > 0 ? 1 : -1, "wheel");
          return;
        }
        distance = clamp(distance * Math.exp(event.deltaY * 0.001), minDistance, maxDistance);
        updateCamera();
      }

      function isEditableTarget(targetElement) {
        if (!targetElement) return false;
        var tagName = String(targetElement.tagName || "").toLowerCase();
        return targetElement.isContentEditable || tagName === "input" || tagName === "textarea" || tagName === "select";
      }

      function onKeyDown(event) {
        if (navigationMode !== "human" || isEditableTarget(event.target)) return;
        var key = String(event.key || "").toLowerCase();
        if (key === "w" || key === "arrowup") walkKeys.add("forward");
        else if (key === "s" || key === "arrowdown") walkKeys.add("backward");
        else if (key === "a" || key === "arrowleft") walkKeys.add("left");
        else if (key === "d" || key === "arrowright") walkKeys.add("right");
        else if (key === "shift") walkKeys.add("boost");
        else return;
        event.preventDefault();
      }

      function onKeyUp(event) {
        var key = String(event.key || "").toLowerCase();
        if (key === "w" || key === "arrowup") walkKeys.delete("forward");
        else if (key === "s" || key === "arrowdown") walkKeys.delete("backward");
        else if (key === "a" || key === "arrowleft") walkKeys.delete("left");
        else if (key === "d" || key === "arrowright") walkKeys.delete("right");
        else if (key === "shift") walkKeys.delete("boost");
      }

      function onUpdate(dt) {
        if (navigationMode !== "human") return;
        var forwardAmount = (walkKeys.has("forward") ? 1 : 0) - (walkKeys.has("backward") ? 1 : 0);
        var strafeAmount = (walkKeys.has("right") ? 1 : 0) - (walkKeys.has("left") ? 1 : 0);
        if (!forwardAmount && !strafeAmount) return;
        var length = Math.sqrt(forwardAmount * forwardAmount + strafeAmount * strafeAmount) || 1;
        var speed = navigationSpeed() * (walkKeys.has("boost") ? 1.9 : 1);
        moveWalk(forwardAmount / length, strafeAmount / length, speed * Math.min(dt || 0.016, 0.05));
      }

      canvas.addEventListener("pointerdown", onPointerDown);
      canvas.addEventListener("pointermove", onPointerMove);
      canvas.addEventListener("pointerup", onPointerUp);
      canvas.addEventListener("pointercancel", onPointerUp);
      canvas.addEventListener("wheel", onWheel, { passive: false });
      window.addEventListener("resize", resize);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("keyup", onKeyUp);
      document.addEventListener("visibilitychange", onVisibilityChange);
      app.on("update", onUpdate);

      if (window.ResizeObserver) {
        resizeObserver = new ResizeObserver(resize);
        resizeObserver.observe(container);
      }

      app.start();
      onVisibilityChange();
      resize();
      updateCamera();

      return new Promise(function (resolve, reject) {
        loading.setProgress(4);
        loading.setLabel("Splat dosyasi yukleniyor");

        loadGsplatAsset(app, pc, source, loading.setProgress, function (err, asset) {
          if (destroyed) return;

          if (err || !asset) {
            loading.fail("Splat dosyasi acilamadi");
            reject(new Error(String(err || "Splat asset olusmadi.")));
            return;
          }

          try {
            loading.setProgress(96);
            loading.setLabel("Sahne hazirlaniyor");
            splat.addComponent("gsplat", { asset: asset });
            fitToResource(asset.resource);
            loading.complete();

            resolve({
              focusHotspot: setHotspotPose,
              setNavigationMode: setNavigationMode,
              stepNavigation: stepNavigation,
              getCameraPoint: getCameraPoint,
              getRuntimeProfile: getRuntimeProfile,
              setNavigationPoints: setNavigationPoints,
              destroy: destroy
            });
          } catch (error) {
            loading.fail("Splat render baslatilamadi");
            reject(error);
          }
        });
      });

      function destroy() {
        destroyed = true;
        canvas.removeEventListener("pointerdown", onPointerDown);
        canvas.removeEventListener("pointermove", onPointerMove);
        canvas.removeEventListener("pointerup", onPointerUp);
        canvas.removeEventListener("pointercancel", onPointerUp);
        canvas.removeEventListener("wheel", onWheel);
        window.removeEventListener("resize", resize);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("keyup", onKeyUp);
        document.removeEventListener("visibilitychange", onVisibilityChange);
        app.off("update", onUpdate);
        resizeObserver?.disconnect();
        app.destroy();
        container.replaceChildren();
      }
    });
  }

  window.SplatViewer = {
    mount: mount
  };
})();
