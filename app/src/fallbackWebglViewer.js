// Splat kaynagi yokken arayuz ve etkilesimleri sinamak icin hafif WebGL demo sahnesi kurar.

export function createFallbackWebglViewer(container, property, analytics) {
  const canvas = document.createElement("canvas");
  canvas.className = "viewer-canvas";
  container.appendChild(canvas);

  const gl = canvas.getContext("webgl", {
    alpha: false,
    antialias: true,
    powerPreference: "high-performance"
  });

  if (!gl) {
    const fallback = document.createElement("div");
    fallback.className = "viewer-empty";
    fallback.textContent = "Bu cihazda WebGL baslatilamadi.";
    container.appendChild(fallback);
    return { dispose() {} };
  }

  const program = createProgram(
    gl,
    `
      attribute vec3 a_position;
      attribute vec3 a_color;
      uniform mat4 u_matrix;
      uniform float u_pointScale;
      varying vec3 v_color;

      void main() {
        vec4 projected = u_matrix * vec4(a_position, 1.0);
        gl_Position = projected;
        gl_PointSize = max(1.5, u_pointScale / max(1.0, projected.w));
        v_color = a_color;
      }
    `,
    `
      precision mediump float;
      varying vec3 v_color;

      void main() {
        vec2 uv = gl_PointCoord.xy - vec2(0.5);
        float alpha = smoothstep(0.28, 0.12, length(uv));
        gl_FragColor = vec4(v_color, alpha);
      }
    `
  );
  const locations = {
    position: gl.getAttribLocation(program, "a_position"),
    color: gl.getAttribLocation(program, "a_color"),
    matrix: gl.getUniformLocation(program, "u_matrix"),
    pointScale: gl.getUniformLocation(program, "u_pointScale")
  };

  const cloud = createRoomPointCloud(property);
  const buffers = [[cloud.positions, locations.position], [cloud.colors, locations.color]].map(([data, location]) => {
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, 3, gl.FLOAT, false, 0, 0);
    return buffer;
  });

  let animationFrame = 0;
  let width = 1;
  let height = 1;
  let projection = perspective(Math.PI / 3.4, 1, 0.1, 80);
  let yaw = -0.45;
  let pitch = -0.12;
  let distance = 8.6;
  let targetYaw = yaw;
  let targetPitch = pitch;
  let targetDistance = distance;
  let isDragging = false;
  let lastX = 0;
  let lastY = 0;

  const listeners = [
    [canvas, "pointerdown", onPointerDown],
    [canvas, "pointermove", onPointerMove],
    [window, "pointerup", onPointerUp],
    [canvas, "wheel", onWheel, { passive: false }]
  ];
  listeners.forEach(([target, type, handler, options]) => target.addEventListener(type, handler, options));

  gl.useProgram(program);
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(0.035, 0.037, 0.043, 1);

  function resize() {
    const rect = container.getBoundingClientRect();
    const pixelRatio = Math.min(window.devicePixelRatio || 1, 1.75);
    width = Math.max(1, Math.floor(rect.width * pixelRatio));
    height = Math.max(1, Math.floor(rect.height * pixelRatio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.uniform1f(locations.pointScale, Math.max(7, height * 0.015));
    projection = perspective(Math.PI / 3.4, width / height, 0.1, 80);
  }

  function render(time) {
    yaw += (targetYaw - yaw) * 0.08;
    pitch += (targetPitch - pitch) * 0.08;
    distance += (targetDistance - distance) * 0.08;

    const camera = orbitCamera(yaw + Math.sin(time * 0.00012) * 0.02, pitch, distance);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.uniformMatrix4fv(locations.matrix, false, multiply(projection, camera));
    gl.drawArrays(gl.POINTS, 0, cloud.count);
    animationFrame = window.requestAnimationFrame(render);
  }

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(container);
  resize();
  function onPointerDown(event) {
    isDragging = true;
    lastX = event.clientX;
    lastY = event.clientY;
    canvas.setPointerCapture(event.pointerId);
    analytics.interaction("viewer_pointer_down", { x: event.clientX, y: event.clientY });
  }

  function onPointerMove(event) {
    if (!isDragging) return;
    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;
    lastX = event.clientX;
    lastY = event.clientY;
    targetYaw += dx * 0.006;
    targetPitch = clamp(targetPitch + dy * 0.004, -0.8, 0.55);
    analytics.interaction("viewer_orbit", {
      yaw: Number(targetYaw.toFixed(3)),
      pitch: Number(targetPitch.toFixed(3))
    });
  }

  function onPointerUp() {
    isDragging = false;
  }

  function onWheel(event) {
    event.preventDefault();
    targetDistance = clamp(targetDistance + event.deltaY * 0.006, 4.2, 14);
    analytics.interaction("viewer_zoom", {
      distance: Number(targetDistance.toFixed(2))
    });
  }

  animationFrame = window.requestAnimationFrame(render);

  return {
    focusHotspot(hotspot) {
      targetYaw = hotspot.yaw ?? targetYaw;
      targetPitch = hotspot.pitch ?? targetPitch;
      targetDistance = hotspot.distance ?? targetDistance;
      analytics.send("hotspot_focus", { id: hotspot.id, label: hotspot.label });
    },
    dispose() {
      window.cancelAnimationFrame(animationFrame);
      resizeObserver.disconnect();
      listeners.forEach(([target, type, handler]) => target.removeEventListener(type, handler));
      buffers.forEach((buffer) => gl.deleteBuffer(buffer));
      gl.deleteProgram(program);
      canvas.remove();
    }
  };
}

function createRoomPointCloud(property) {
  const count = 9200;
  const positions = new Float32Array(count * 3);
  const colors = new Float32Array(count * 3);
  const palette = property.visualPalette || {
    wall: [0.86, 0.88, 0.86],
    floor: [0.56, 0.44, 0.32],
    accent: [0.13, 0.55, 0.48],
    warm: [0.94, 0.62, 0.28],
    shadow: [0.17, 0.19, 0.21]
  };

  for (let i = 0; i < count; i += 1) {
    const index = i * 3;
    const zone = Math.random();
    let x = 0;
    let y = 0;
    let z = 0;
    let color = palette.wall;

    if (zone < 0.34) {
      x = random(-4.2, 4.2);
      z = random(-3.2, 3.2);
      y = random(-1.8, -1.68);
      color = mix(palette.floor, palette.warm, Math.random() * 0.22);
    } else if (zone < 0.7) {
      const side = Math.floor(Math.random() * 4);
      x = side < 2 ? random(-4.3, 4.3) : side === 2 ? -4.35 : 4.35;
      z = side < 2 ? (side === 0 ? -3.35 : 3.35) : random(-3.35, 3.35);
      y = random(-1.55, 1.9);
      color = mix(palette.wall, palette.shadow, Math.random() * 0.12);
    } else if (zone < 0.82) {
      x = random(-3.8, 3.8);
      z = random(-3.0, 3.0);
      y = random(1.85, 2.0);
      color = mix(palette.wall, [1, 1, 1], 0.15);
    } else if (zone < 0.93) {
      x = random(-2.6, 1.2);
      z = random(-1.2, 1.4);
      y = random(-1.3, -0.35);
      color = mix(palette.accent, palette.shadow, Math.random() * 0.25);
    } else {
      x = random(1.3, 3.6);
      z = random(-2.6, -1.0);
      y = random(-1.2, 0.9);
      color = mix(palette.warm, palette.wall, Math.random() * 0.28);
    }

    positions[index] = x + random(-0.025, 0.025);
    positions[index + 1] = y + random(-0.025, 0.025);
    positions[index + 2] = z + random(-0.025, 0.025);

    colors[index] = clamp(color[0] + random(-0.035, 0.035), 0, 1);
    colors[index + 1] = clamp(color[1] + random(-0.035, 0.035), 0, 1);
    colors[index + 2] = clamp(color[2] + random(-0.035, 0.035), 0, 1);
  }

  return { positions, colors, count };
}

function createProgram(gl, vertexSource, fragmentSource) {
  const program = gl.createProgram();

  for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, fragmentSource]]) {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) || "Shader derlenemedi.");
    }
    gl.attachShader(program, shader);
  }

  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || "WebGL programi baslatilamadi.");
  }
  return program;
}
function orbitCamera(yaw, pitch, distance) {
  const eye = [
    Math.cos(pitch) * Math.sin(yaw) * distance,
    Math.sin(pitch) * distance + 0.2,
    Math.cos(pitch) * Math.cos(yaw) * distance
  ];
  return lookAt(eye, [0, -0.25, 0], [0, 1, 0]);
}

function perspective(fieldOfView, aspect, near, far) {
  const f = 1 / Math.tan(fieldOfView / 2);
  const rangeInv = 1 / (near - far);

  return new Float32Array([
    f / aspect,
    0,
    0,
    0,
    0,
    f,
    0,
    0,
    0,
    0,
    (near + far) * rangeInv,
    -1,
    0,
    0,
    near * far * rangeInv * 2,
    0
  ]);
}

function lookAt(eye, target, up) {
  const zAxis = normalize([
    eye[0] - target[0],
    eye[1] - target[1],
    eye[2] - target[2]
  ]);
  const xAxis = normalize(cross(up, zAxis));
  const yAxis = cross(zAxis, xAxis);

  return new Float32Array([
    xAxis[0],
    yAxis[0],
    zAxis[0],
    0,
    xAxis[1],
    yAxis[1],
    zAxis[1],
    0,
    xAxis[2],
    yAxis[2],
    zAxis[2],
    0,
    -dot(xAxis, eye),
    -dot(yAxis, eye),
    -dot(zAxis, eye),
    1
  ]);
}

function multiply(a, b) {
  const out = new Float32Array(16);
  for (let column = 0; column < 4; column += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[column * 4 + row] =
        a[0 * 4 + row] * b[column * 4 + 0] +
        a[1 * 4 + row] * b[column * 4 + 1] +
        a[2 * 4 + row] * b[column * 4 + 2] +
        a[3 * 4 + row] * b[column * 4 + 3];
    }
  }
  return out;
}

function normalize(value) {
  const length = Math.hypot(value[0], value[1], value[2]) || 1;
  return [value[0] / length, value[1] / length, value[2] / length];
}

function cross(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0]
  ];
}

function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function mix(a, b, amount) {
  return [
    a[0] + (b[0] - a[0]) * amount,
    a[1] + (b[1] - a[1]) * amount,
    a[2] + (b[2] - a[2]) * amount
  ];
}

function random(min, max) {
  return min + Math.random() * (max - min);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

