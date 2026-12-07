// Einzelteil-Viewer: zeigt ein Teil aus der BTLx einer .3dlm in 3D, mit Massen und Bearbeitungen.
//
// Koordinaten: BTLx-Teilkoordinaten in mm (x = Länge, y = Höhe, z = Breite), in der Szene in Metern.
// Die Form kommt aus <Shape> der BTLx. Die Masse rechnet die App aus Länge/Breite/Höhe und aus den
// Positionen der Bearbeitungen (StartX). Wird nur geladen, wenn jemand einen Plan öffnet.
import * as THREE from "./vendor/three/three.bundle.js";

const S = 1 / 1000; // mm -> m

// Bearbeitungen, die nur das Teil ablängen (gerader Schnitt). Ein Teil nur mit solchen gilt als rechteckig.
function straightCut(p) {
  if (p.t !== "JackRafterCut") return false;
  const a = Number(p.v.Angle ?? 90), i = Number(p.v.Inclination ?? 90);
  return Math.abs(a - 90) < 0.01 && Math.abs(i - 90) < 0.01;
}
export function isRectangular(part) { return part.proc.every(straightCut); }

// Bearbeitungen, die als Position entlang der Länge bemasst und markiert werden
export function markedProcessings(part) {
  return part.proc.filter(p => p.t !== "JackRafterCut" && Number.isFinite(Number(p.v.StartX)));
}

export function fmtMm(v) {
  const r = Math.round(v * 10) / 10;
  return Math.abs(r - Math.round(r)) < 0.05 ? String(Math.round(r)) : r.toFixed(1);
}

export function createPartViewer(host, part, { dark = false } = {}) {
  const C = dark
    ? { body: 0xc9a46a, edge: 0x1a1a18, dim: 0x7cc68a, mark: 0xff8a50 }
    : { body: 0xe0bf86, edge: 0x2b2a27, dim: 0x2f6b3a, mark: 0xd2521d };

  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  host.prepend(renderer.domElement);
  const labelLayer = document.createElement("div");
  labelLayer.className = "lbls";
  host.appendChild(labelLayer);

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(35, 1, 0.01, 500);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f96, 2.0));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(2, 4, 3);
  scene.add(sun);

  // ---------- Form ----------
  const L = part.length || 0, W = part.width || 0, H = part.height || 0;
  const pts = [];
  let faces = [];
  if (part.shape) {
    for (let i = 0; i + 2 < part.shape.p.length; i += 3) pts.push(new THREE.Vector3(part.shape.p[i], part.shape.p[i + 1], part.shape.p[i + 2]));
    let cur = [];
    for (const k of part.shape.f) { if (k < 0) { if (cur.length >= 3) faces.push(cur); cur = []; } else if (pts[k]) cur.push(k); }
    if (cur.length >= 3) faces.push(cur);
  }
  if (!faces.length) { // ohne Form: Quader aus L/B/H
    pts.length = 0;
    for (const [x, y, z] of [[0, 0, 0], [L, 0, 0], [L, H, 0], [0, H, 0], [0, 0, W], [L, 0, W], [L, H, W], [0, H, W]]) pts.push(new THREE.Vector3(x, y, z));
    faces = [[0, 3, 2, 1], [4, 5, 6, 7], [0, 1, 5, 4], [3, 7, 6, 2], [0, 4, 7, 3], [1, 2, 6, 5]];
  }
  const box = new THREE.Box3().setFromPoints(pts);
  const tri = [], edgeSet = new Map();
  for (const f of faces) {
    const poly = f.map(k => pts[k]);
    // Flächennormale (Newell), dann in die Ebene projizieren und triangulieren (auch nicht-konvexe Flächen)
    const n = new THREE.Vector3();
    for (let i = 0; i < poly.length; i++) {
      const a = poly[i], b = poly[(i + 1) % poly.length];
      n.x += (a.y - b.y) * (a.z + b.z); n.y += (a.z - b.z) * (a.x + b.x); n.z += (a.x - b.x) * (a.y + b.y);
    }
    if (n.lengthSq() < 1e-12) continue;
    n.normalize();
    const u = Math.abs(n.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 1, 0);
    u.sub(n.clone().multiplyScalar(u.dot(n))).normalize();
    const v = n.clone().cross(u);
    const flat = poly.map(p => new THREE.Vector2(p.dot(u), p.dot(v)));
    let idx = THREE.ShapeUtils.triangulateShape(flat, []);
    for (const [a, b, c] of idx) {
      const A = poly[a], B = poly[b], Cc = poly[c];
      const tn = B.clone().sub(A).cross(Cc.clone().sub(A));
      const [p1, p2] = tn.dot(n) >= 0 ? [B, Cc] : [Cc, B];
      tri.push(A.x, A.y, A.z, p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
    }
    for (let i = 0; i < f.length; i++) {
      const a = f[i], b = f[(i + 1) % f.length], key = a < b ? a + ":" + b : b + ":" + a;
      edgeSet.set(key, [a, b]);
    }
  }
  const root = new THREE.Group();
  root.scale.setScalar(S);
  scene.add(root);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute("position", new THREE.Float32BufferAttribute(tri, 3));
  geo.computeVertexNormals();
  const bodyMat = new THREE.MeshStandardMaterial({ color: C.body, roughness: 0.85, metalness: 0, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
  root.add(new THREE.Mesh(geo, bodyMat));
  const ev = [];
  for (const [a, b] of edgeSet.values()) ev.push(pts[a].x, pts[a].y, pts[a].z, pts[b].x, pts[b].y, pts[b].z);
  const eg = new THREE.BufferGeometry();
  eg.setAttribute("position", new THREE.Float32BufferAttribute(ev, 3));
  root.add(new THREE.LineSegments(eg, new THREE.LineBasicMaterial({ color: C.edge })));

  // ---------- Masse und Markierungen ----------
  const labels = []; // { pos: Vector3 (mm), el, group }
  const dimGroup = new THREE.Group(), markGroup = new THREE.Group();
  root.add(dimGroup, markGroup);
  const xmin = Math.min(0, box.min.x), xmax = Math.max(L, box.max.x);
  const ymin = box.min.y, ymax = box.max.y, zmin = box.min.z, zmax = box.max.z;
  const size = Math.max(ymax - ymin, zmax - zmin, 1);
  const off = Math.max(40, size * 0.35);
  const label = (text, pos, group, cls = "") => {
    const el = document.createElement("span");
    el.className = "lbl " + cls; el.textContent = text;
    labelLayer.appendChild(el);
    labels.push({ pos, el, group });
  };
  const lineMat = new THREE.LineBasicMaterial({ color: C.dim, depthTest: false, transparent: true });
  // Masskette: Punkte entlang dir, Masslinie um n*off versetzt
  function chain(points, dir, n, distance, group) {
    if (points.length < 2) return;
    const seg = [], push = (a, b) => seg.push(a.x, a.y, a.z, b.x, b.y, b.z);
    const tick = dir.clone().add(n).normalize().multiplyScalar(size * 0.06);
    const lineAt = p => p.clone().addScaledVector(n, distance);
    points.forEach(p => {
      push(p.clone().addScaledVector(n, size * 0.04), p.clone().addScaledVector(n, distance + size * 0.08));
      const q = lineAt(p); push(q.clone().sub(tick), q.clone().add(tick));
    });
    push(lineAt(points[0]), lineAt(points[points.length - 1]));
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(seg, 3));
    const ls = new THREE.LineSegments(g, lineMat);
    ls.renderOrder = 10;
    group.add(ls);
    for (let i = 0; i + 1 < points.length; i++) {
      const len = points[i + 1].clone().sub(points[i]).dot(dir);
      if (Math.abs(len) < 0.05) continue;
      label(fmtMm(Math.abs(len)), lineAt(points[i]).lerp(lineAt(points[i + 1]), 0.5).addScaledVector(n, size * 0.12), group);
    }
  }
  const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
  const lbh = new THREE.Group(), procDims = new THREE.Group();
  dimGroup.add(lbh, procDims);
  // Länge unten vorne, Höhe und Breite am Anfang
  chain([new THREE.Vector3(xmin, ymin, zmax), new THREE.Vector3(xmax, ymin, zmax)], X, Y.clone().negate(), off, lbh);
  chain([new THREE.Vector3(xmin, ymin, zmax), new THREE.Vector3(xmin, ymax, zmax)], Y, X.clone().negate(), off, lbh);
  chain([new THREE.Vector3(xmin, ymax, zmin), new THREE.Vector3(xmin, ymax, zmax)], Z, Y, off * 0.6, lbh);

  const marked = markedProcessings(part);
  const rect = isRectangular(part);
  if (!rect) {
    // Formkanten entlang der Länge (schräge Abschnitte, Versätze): je Längskante die Eckpunkte,
    // sofern sie von der Gesamtlänge abweichen; gleiche Ketten nur einmal
    const r1 = (v) => Math.round(v * 10) / 10, full = [r1(xmin), r1(xmax)];
    const key = (a) => a.join("|"), drawn = new Set([key(full)]);
    const edges = [[ymax, zmax, Y, 1], [ymin, zmax, Y.clone().negate(), 1.9], [ymax, zmin, Z.clone().negate(), 1], [ymin, zmin, Z.clone().negate(), 1.9]];
    for (const [y, z, n, f] of edges) {
      const xs = [...new Set(pts.filter(p => Math.abs(p.y - y) < 0.05 && Math.abs(p.z - z) < 0.05).map(p => r1(p.x)))].sort((a, b) => a - b);
      if (xs.length < 2) continue;
      const k = key(xs);
      if (drawn.has(k)) continue;
      drawn.add(k);
      const all = [...new Set([full[0], ...xs, full[1]])].sort((a, b) => a - b);
      chain(all.map(x => new THREE.Vector3(x, y, z)), X, n, off * (n === Y && marked.length ? 1.9 : f), procDims);
    }
    // Winkel schräger Abschnitte an der Stirn
    for (const p of part.proc.filter(p => p.t === "JackRafterCut" && !straightCut(p))) {
      const atEnd = p.v.Orientation === "end";
      const a = Number(p.v.Angle ?? 90), i = Number(p.v.Inclination ?? 90);
      const txt = [Math.abs(a - 90) >= 0.01 ? `W ${fmtMm(a)}°` : "", Math.abs(i - 90) >= 0.01 ? `N ${fmtMm(i)}°` : ""].filter(Boolean).join(" · ");
      label(txt, new THREE.Vector3(atEnd ? xmax : xmin, ymax + off * 0.4, zmax), procDims, "ang");
    }
  }
  if (!rect && marked.length) {
    // Kette der Bearbeitungen entlang der Länge, oben
    const xs = [0, ...marked.map(p => Number(p.v.StartX)), L || xmax].map(x => Math.round(x * 10) / 10);
    const uniq = [...new Set(xs)].sort((a, b) => a - b);
    chain(uniq.map(x => new THREE.Vector3(x, ymax, zmax)), X, Y, off, procDims);
    // Markierung pro Bearbeitung: Querschnitt-Rahmen an StartX mit Nummer
    const seg = [];
    marked.forEach((p, i) => {
      const x = Number(p.v.StartX);
      const c = [[x, ymin, zmin], [x, ymax, zmin], [x, ymax, zmax], [x, ymin, zmax]];
      for (let k = 0; k < 4; k++) seg.push(...c[k], ...c[(k + 1) % 4]);
      label(String(i + 1), new THREE.Vector3(x, ymax + size * 0.12, (zmin + zmax) / 2), markGroup, "num");
    });
    const g = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute(seg, 3));
    const ls = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ color: C.mark, depthTest: false, transparent: true }));
    ls.renderOrder = 11;
    markGroup.add(ls);
  }

  // ---------- Kamera und Steuerung ----------
  const center = new THREE.Vector3((xmin + xmax) / 2, (ymin + ymax) / 2, (zmin + zmax) / 2).multiplyScalar(S);
  const radius = new THREE.Vector3(xmax - xmin + off, ymax - ymin + 4 * off, zmax - zmin + off).length() * S / 2;
  const controls = new THREE.OrbitControls(camera, renderer.domElement);
  controls.target.copy(center);
  controls.screenSpacePanning = true;
  controls.touches = { ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN };
  controls.minDistance = radius * 0.05; controls.maxDistance = radius * 20;

  const VIEWS = {
    iso: [new THREE.Vector3(0.55, 0.6, 1).normalize(), Y],
    front: [Z, Y],          // auf die breite Seite (x/y-Ebene)
    top: [Y, Z.clone().negate()],
    end: [X.clone().negate(), Y],
  };
  function setView(name) {
    const [dir, up] = VIEWS[name] || VIEWS.iso;
    const aspect = Math.max(camera.aspect, 0.3);
    const fit = radius / Math.sin(THREE.MathUtils.degToRad(camera.fov / 2)) / Math.min(1, aspect) * 1.05;
    camera.up.copy(up);
    camera.position.copy(center).addScaledVector(dir, fit);
    camera.near = fit / 200; camera.far = fit * 50; camera.updateProjectionMatrix();
    controls.target.copy(center);
    controls.update();
    render();
  }

  const rank = l => l.el.classList.contains("num") ? 0 : l.group === lbh ? 1 : l.el.classList.contains("ang") ? 2 : 3;
  const byPriority = labels.slice().sort((a, b) => rank(a) - rank(b));
  const tmp = new THREE.Vector3();
  function render() {
    renderer.render(scene, camera);
    const w = host.clientWidth, h = host.clientHeight;
    // Beschriftungen, die eine wichtigere überdecken würden, ausblenden (Nummern zuerst, dann L/B/H, dann Ketten)
    const placed = [];
    for (const l of byPriority) {
      if (!isVisible(l.group)) { l.el.style.display = "none"; continue; }
      tmp.copy(l.pos).multiplyScalar(S).project(camera);
      if (tmp.z > 1 || tmp.z < -1) { l.el.style.display = "none"; continue; }
      l.el.style.display = "";
      if (!l.w) { l.w = l.el.offsetWidth; l.h = l.el.offsetHeight; }
      const x = (tmp.x + 1) / 2 * w, y = (1 - tmp.y) / 2 * h;
      const r = [x - l.w / 2 - 2, y - l.h / 2 - 1, x + l.w / 2 + 2, y + l.h / 2 + 1];
      if (placed.some(q => r[0] < q[2] && q[0] < r[2] && r[1] < q[3] && q[1] < r[3])) { l.el.style.display = "none"; continue; }
      placed.push(r);
      l.el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -50%)`;
    }
  }
  const isVisible = o => { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; };
  controls.addEventListener("change", render);

  function resize() {
    const w = host.clientWidth, h = host.clientHeight;
    if (!w || !h) return;
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = w + "px"; renderer.domElement.style.height = h + "px";
    camera.aspect = w / h; camera.updateProjectionMatrix();
    render();
  }
  const ro = new ResizeObserver(resize);
  ro.observe(host);
  resize();
  // lange, schlanke Teile sind in der Seitenansicht besser lesbar
  const startView = xmax - xmin > 6 * size ? "front" : "iso";
  setView(startView);

  return {
    rectangular: rect,
    marked,
    startView,
    setView,
    setDims(on) { dimGroup.visible = on; markGroup.visible = on; render(); },
    setLbh(on) { lbh.visible = on; render(); },
    setXray(on) {
      bodyMat.transparent = on; bodyMat.opacity = on ? 0.3 : 1; bodyMat.depthWrite = !on; bodyMat.needsUpdate = true; render();
    },
    dispose() {
      ro.disconnect(); controls.dispose();
      scene.traverse(o => { if (o.geometry) o.geometry.dispose(); if (o.material) o.material.dispose(); });
      renderer.dispose(); renderer.domElement.remove(); labelLayer.remove();
    },
  };
}
