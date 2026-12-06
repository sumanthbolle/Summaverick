/* Decorative desktop-only hero scene. The approved bitmap logo remains the
 * primary artwork; this module supplies restrained glass and spectral light. */

import * as THREE from "../vendor/three.module.min.js";

export function initHeroScene(canvas, { hero, toggle } = {}) {
  if (!canvas || !hero) return null;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: window.innerWidth > 960,
      powerPreference: "high-performance",
    });
  } catch (error) {
    canvas.hidden = true;
    return null;
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.08;
  renderer.setClearColor(0x000000, 0);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(0x050608, 0.075);
  const camera = new THREE.PerspectiveCamera(42, 1, 0.1, 40);
  camera.position.set(0, 0, 6.2);

  const world = new THREE.Group();
  world.position.set(1.72, 0.08, 0);
  scene.add(world);

  const coreMaterial = new THREE.MeshPhysicalMaterial({
    color: 0x101722,
    metalness: 0.04,
    roughness: 0.12,
    transmission: 0.82,
    thickness: 1.35,
    ior: 1.38,
    clearcoat: 1,
    clearcoatRoughness: 0.12,
    transparent: true,
    opacity: 0.72,
  });
  const core = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1.08, 4),
    coreMaterial,
  );
  core.scale.set(1.16, 0.84, 0.62);
  world.add(core);

  const shell = new THREE.Mesh(
    new THREE.IcosahedronGeometry(1.17, 2),
    new THREE.MeshBasicMaterial({
      color: 0xbdefff,
      wireframe: true,
      transparent: true,
      opacity: 0.08,
      blending: THREE.AdditiveBlending,
    }),
  );
  shell.scale.copy(core.scale);
  world.add(shell);

  const ringMaterial = new THREE.MeshBasicMaterial({
    color: 0x8fe8ff,
    transparent: true,
    opacity: 0.2,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });
  const rings = [1.55, 1.88, 2.18].map((radius, index) => {
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(radius, 0.008 + index * 0.002, 8, 128),
      ringMaterial.clone(),
    );
    ring.rotation.set(
      0.45 + index * 0.7,
      0.72 - index * 0.32,
      index * 0.85,
    );
    ring.material.color.set(index === 1 ? 0xff69dd : 0x8fe8ff);
    ring.material.opacity = 0.16 - index * 0.025;
    world.add(ring);
    return ring;
  });
  ringMaterial.dispose();

  const makeRibbon = (color, offset, twist) => {
    const curve = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-2.5, -0.25 + offset, -0.9),
      new THREE.Vector3(-1.25, 0.42 + offset, -0.45),
      new THREE.Vector3(0, -0.18 + offset, -0.2),
      new THREE.Vector3(1.4, 0.32 + offset, -0.5),
      new THREE.Vector3(2.7, -0.12 + offset, -1),
    ]);
    const ribbon = new THREE.Mesh(
      new THREE.TubeGeometry(curve, 96, 0.012, 6, false),
      new THREE.MeshBasicMaterial({
        color,
        transparent: true,
        opacity: 0.28,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
      }),
    );
    ribbon.rotation.z = twist;
    world.add(ribbon);
    return ribbon;
  };
  const ribbons = [
    makeRibbon(0x33d6ff, 0.08, -0.08),
    makeRibbon(0xff4fd8, -0.2, 0.11),
  ];

  const dustGeometry = new THREE.BufferGeometry();
  const dustPositions = new Float32Array(210 * 3);
  for (let index = 0; index < dustPositions.length; index += 3) {
    const radius = 1.4 + Math.random() * 2.4;
    const angle = Math.random() * Math.PI * 2;
    dustPositions[index] = Math.cos(angle) * radius;
    dustPositions[index + 1] = (Math.random() - 0.5) * 3.4;
    dustPositions[index + 2] = Math.sin(angle) * radius - 0.6;
  }
  dustGeometry.setAttribute(
    "position",
    new THREE.BufferAttribute(dustPositions, 3),
  );
  const dust = new THREE.Points(
    dustGeometry,
    new THREE.PointsMaterial({
      color: 0xc9f5ff,
      size: 0.018,
      transparent: true,
      opacity: 0.38,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    }),
  );
  world.add(dust);

  scene.add(new THREE.HemisphereLight(0xffffff, 0x101326, 1.3));
  const cyanLight = new THREE.PointLight(0x33d6ff, 13, 14, 2);
  cyanLight.position.set(3.6, 2.4, 3.8);
  scene.add(cyanLight);
  const magentaLight = new THREE.PointLight(0xff4fd8, 11, 13, 2);
  magentaLight.position.set(-2.8, -1.6, 3.2);
  scene.add(magentaLight);
  const whiteLight = new THREE.DirectionalLight(0xffffff, 2.8);
  whiteLight.position.set(0.4, 2.8, 4.5);
  scene.add(whiteLight);

  let frame = 0;
  let destroyed = false;
  let inView = true;
  let userPaused = false;
  let scrollProgress = 0;
  const pointer = { x: 0, y: 0 };
  const pointerFine = window.matchMedia("(pointer: fine)").matches;
  const shouldRender = () =>
    !destroyed && !userPaused && inView && !document.hidden;

  const resize = () => {
    const width = Math.max(canvas.clientWidth, 1);
    const height = Math.max(canvas.clientHeight, 1);
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
  };
  const onScroll = () => {
    const bounds = hero.getBoundingClientRect();
    scrollProgress = THREE.MathUtils.clamp(-bounds.top / bounds.height, 0, 1);
  };
  const onPointerMove = (event) => {
    if (!pointerFine) return;
    pointer.x = (event.clientX / window.innerWidth - 0.5) * 0.26;
    pointer.y = (event.clientY / window.innerHeight - 0.5) * 0.18;
  };

  let previous = performance.now();
  const render = (now = performance.now()) => {
    const delta = Math.min((now - previous) / 1000, 0.05);
    previous = now;
    core.rotation.y += delta * 0.12;
    core.rotation.x = THREE.MathUtils.lerp(core.rotation.x, pointer.y, 0.035);
    shell.rotation.y -= delta * 0.045;
    shell.rotation.z += delta * 0.025;
    rings.forEach((ring, index) => {
      ring.rotation.z += delta * (0.025 + index * 0.012);
    });
    ribbons[0].position.y = Math.sin(now * 0.00035) * 0.045;
    ribbons[1].position.y = Math.cos(now * 0.0003) * 0.055;
    dust.rotation.y += delta * 0.018;
    world.rotation.y = THREE.MathUtils.lerp(
      world.rotation.y,
      pointer.x + scrollProgress * 0.12,
      0.03,
    );
    world.position.y = 0.08 + scrollProgress * 0.24;
    camera.position.z = 6.2 + scrollProgress * 0.25;
    renderer.render(scene, camera);
  };
  const loop = (now) => {
    frame = 0;
    if (!shouldRender()) return;
    render(now);
    frame = requestAnimationFrame(loop);
  };
  const syncLoop = () => {
    if (shouldRender() && !frame) {
      previous = performance.now();
      frame = requestAnimationFrame(loop);
    } else if (!shouldRender() && frame) {
      cancelAnimationFrame(frame);
      frame = 0;
    }
  };

  const setPaused = (paused) => {
    userPaused = paused;
    if (toggle) {
      toggle.setAttribute("aria-pressed", String(paused));
      toggle.textContent = paused ? "Resume ambient motion" : "Pause ambient motion";
    }
    if (paused) render();
    syncLoop();
  };
  const onToggle = () => setPaused(!userPaused);
  const onVisibility = () => syncLoop();
  const observer = new IntersectionObserver(
    ([entry]) => {
      inView = Boolean(entry?.isIntersecting);
      syncLoop();
    },
    { rootMargin: "120px" },
  );

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    observer.disconnect();
    window.removeEventListener("resize", resize);
    window.removeEventListener("scroll", onScroll);
    window.removeEventListener("pointermove", onPointerMove);
    document.removeEventListener("visibilitychange", onVisibility);
    window.removeEventListener("pagehide", destroy);
    canvas.removeEventListener("webglcontextlost", onContextLost);
    toggle?.removeEventListener("click", onToggle);
    scene.traverse((object) => {
      object.geometry?.dispose?.();
      if (Array.isArray(object.material)) {
        object.material.forEach((material) => material.dispose());
      } else {
        object.material?.dispose?.();
      }
    });
    scene.clear();
    renderer.dispose();
  };
  const onContextLost = (event) => {
    event.preventDefault();
    canvas.classList.remove("is-ready");
    canvas.hidden = true;
    if (toggle) toggle.hidden = true;
    destroy();
  };

  resize();
  onScroll();
  render();
  canvas.classList.add("is-ready");
  if (toggle) {
    toggle.hidden = false;
    toggle.setAttribute("aria-pressed", "false");
    toggle.addEventListener("click", onToggle);
  }
  observer.observe(hero);
  window.addEventListener("resize", resize, { passive: true });
  window.addEventListener("scroll", onScroll, { passive: true });
  if (pointerFine) window.addEventListener("pointermove", onPointerMove, { passive: true });
  document.addEventListener("visibilitychange", onVisibility);
  window.addEventListener("pagehide", destroy, { once: true });
  canvas.addEventListener("webglcontextlost", onContextLost, { once: true });
  syncLoop();

  return { destroy, pause: () => setPaused(true), resume: () => setPaused(false) };
}
