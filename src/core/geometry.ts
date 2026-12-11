import Module, { type Manifold, type ManifoldToplevel, type CrossSection } from 'manifold-3d';
import wasmUrl from 'manifold-3d/manifold.wasm?url';
import * as THREE from 'three';
import { toCreasedNormals } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { DesignDoc, MeshAsset, Params, Polygons, SceneNode, Vec3 } from './types';

/**
 * Solid modelling on top of Manifold (WASM). This is the local replacement for
 * Tinkercad's server-side `/evaluate`: every node becomes a Manifold in its own
 * local space, groups unite their solids and subtract their holes.
 */

let wasm: ManifoldToplevel;

export async function initGeometry() {
  wasm = await Module({ locateFile: () => wasmUrl });
  wasm.setup();
  wasm.setMinCircularAngle(6);
  wasm.setMinCircularEdgeLength(0.4);
}

const num = (p: Params, k: string, d: number) => {
  const v = p[k];
  return typeof v === 'number' && isFinite(v) ? v : d;
};
const clampSeg = (n: number) => Math.max(3, Math.min(256, Math.round(n)));

/** Local-space cache: key -> Manifold. Entries are owned by the cache. */
const solidCache = new Map<string, Manifold>();
const meshCache = new Map<string, THREE.BufferGeometry>();
const CACHE_LIMIT = 300;

function cachePut<T>(map: Map<string, T>, key: string, val: T, dispose: (v: T) => void) {
  map.set(key, val);
  if (map.size > CACHE_LIMIT) {
    const first = map.keys().next().value as string;
    const old = map.get(first)!;
    map.delete(first);
    dispose(old);
  }
}

const transformKey = (n: SceneNode) => [n.position, n.rotation, n.scale].flat().map((v) => +v.toFixed(5)).join(',');

/** Geometry identity of a node (transform excluded, as in Tinkercad's recipe hash). */
export function shapeKey(n: SceneNode, assets?: DesignDoc['assets']): string {
  if (n.kind === 'group') {
    const kids = (n.children ?? []).filter((c) => !c.hidden).map((c) => `${c.hole ? '-' : '+'}${shapeKey(c, assets)}@${transformKey(c)}`);
    return `group(${kids.join(';')})`;
  }
  const p = { ...n.params };
  return `${n.kind}:${JSON.stringify(p)}`;
}

export function nodeMatrix(n: Pick<SceneNode, 'position' | 'rotation' | 'scale'>) {
  const m = new THREE.Matrix4();
  const e = new THREE.Euler(...(n.rotation.map(THREE.MathUtils.degToRad) as Vec3), 'XYZ');
  m.compose(new THREE.Vector3(...n.position), new THREE.Quaternion().setFromEuler(e), new THREE.Vector3(...n.scale));
  return m;
}

const toMat4 = (m: THREE.Matrix4) => m.elements.slice() as unknown as Parameters<Manifold['transform']>[0];

/** Build (or fetch from cache) the node's solid in its local space. */
export function solidOf(n: SceneNode, assets: DesignDoc['assets']): Manifold | null {
  const key = shapeKey(n, assets);
  const hit = solidCache.get(key);
  if (hit) return hit;
  const built = buildLocal(n, assets);
  if (!built) return null;
  cachePut(solidCache, key, built, (m) => m.delete());
  return built;
}

/** Solid of the node with its own transform applied. Caller must delete(). */
export function worldSolid(n: SceneNode, assets: DesignDoc['assets'], parent?: THREE.Matrix4): Manifold | null {
  const local = solidOf(n, assets);
  if (!local) return null;
  const m = parent ? parent.clone().multiply(nodeMatrix(n)) : nodeMatrix(n);
  return local.transform(toMat4(m));
}

function buildLocal(n: SceneNode, assets: DesignDoc['assets']): Manifold | null {
  const { Manifold: M, CrossSection: CS } = wasm;
  const p = n.params;
  switch (n.kind) {
    case 'box': {
      const w = num(p, 'width', 20), d = num(p, 'depth', 20), h = num(p, 'height', 20);
      return M.cube([w, d, h], true).translate(0, 0, h / 2);
    }
    case 'roundBox': {
      const w = num(p, 'width', 20), d = num(p, 'depth', 20), h = num(p, 'height', 20);
      const r = Math.max(0.01, Math.min(num(p, 'radius', 3), w / 2 - 0.01, d / 2 - 0.01, h / 2 - 0.01));
      const seg = clampSeg(num(p, 'segments', 32));
      const corners: Manifold[] = [];
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1])
        corners.push(M.sphere(r, seg).translate(sx * (w / 2 - r), sy * (d / 2 - r), sz * (h / 2 - r) + h / 2));
      const out = M.hull(corners);
      corners.forEach((c) => c.delete());
      return out;
    }
    case 'cylinder': {
      const r = num(p, 'radius', 10), h = num(p, 'height', 20);
      return M.cylinder(h, r, r, clampSeg(num(p, 'sides', 64)));
    }
    case 'cone': {
      const r = num(p, 'radius', 10), rt = Math.max(0, num(p, 'topRadius', 0)), h = num(p, 'height', 20);
      return M.cylinder(h, r, rt, clampSeg(num(p, 'sides', 64)));
    }
    case 'sphere': {
      const r = num(p, 'radius', 10);
      return M.sphere(r, clampSeg(num(p, 'segments', 64))).translate(0, 0, r);
    }
    case 'halfSphere': {
      const r = num(p, 'radius', 10);
      const s = M.sphere(r, clampSeg(num(p, 'segments', 64)));
      const cut = M.cube([r * 3, r * 3, r * 1.5], true).translate(0, 0, r * 0.75);
      const out = s.intersect(cut);
      s.delete();
      cut.delete();
      return out;
    }
    case 'pyramid': {
      const w = num(p, 'width', 20), h = num(p, 'height', 20);
      const base = CS.square([w, w], true);
      const out = base.extrude(h, 0, 0, [0, 0]);
      base.delete();
      return out;
    }
    case 'wedge': {
      const w = num(p, 'width', 20), d = num(p, 'depth', 20), h = num(p, 'height', 20);
      const tri = new CS([[[-w / 2, 0], [w / 2, 0], [-w / 2, h]]]);
      const out = tri.extrude(d).rotate(90, 0, 0).translate(0, d / 2, 0);
      tri.delete();
      return out;
    }
    case 'torus': {
      const R = num(p, 'radius', 10), r = Math.min(num(p, 'tube', 3), R - 0.01);
      const seg = clampSeg(num(p, 'segments', 64));
      const c = CS.circle(r, clampSeg(seg / 2)).translate([R, 0]);
      const out = c.revolve(seg).translate(0, 0, r);
      c.delete();
      return out;
    }
    case 'tube': {
      const r = num(p, 'radius', 10), h = num(p, 'height', 20);
      const wall = Math.min(num(p, 'wall', 2), r - 0.05);
      const sides = clampSeg(num(p, 'sides', 64));
      const outer = CS.circle(r, sides);
      const inner = CS.circle(r - wall, sides);
      const ring = outer.subtract(inner);
      const out = ring.extrude(h);
      [outer, inner, ring].forEach((x) => x.delete());
      return out;
    }
    case 'star': {
      const pts = Math.max(3, Math.round(num(p, 'points', 5)));
      const ro = num(p, 'outer', 12), ri = Math.min(num(p, 'inner', 5), ro);
      const poly: [number, number][] = [];
      for (let i = 0; i < pts * 2; i++) {
        const a = Math.PI / 2 + (i * Math.PI) / pts;
        const r = i % 2 ? ri : ro;
        poly.push([Math.cos(a) * r, Math.sin(a) * r]);
      }
      return extrudePolys([poly], num(p, 'height', 6));
    }
    case 'heart': {
      const s = num(p, 'size', 20) / 34;
      const poly: [number, number][] = [];
      for (let i = 0; i < 96; i++) {
        const t = (i / 96) * Math.PI * 2;
        poly.push([16 * Math.sin(t) ** 3 * s, (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t)) * s]);
      }
      return extrudePolys([poly], num(p, 'height', 6));
    }
    case 'text':
    case 'svg': {
      const outline = p.outline as Polygons | undefined;
      if (!outline || outline.length === 0) return null;
      return extrudePolys(outline, num(p, 'height', 5), n.kind === 'svg' && p.fillRule === 'evenodd' ? 'EvenOdd' : 'NonZero');
    }
    case 'mesh': {
      const asset = assets[String(p.asset)];
      return asset ? manifoldFromAsset(asset) : null;
    }
    case 'group': {
      const kids = (n.children ?? []).filter((c) => !c.hidden);
      const solids: Manifold[] = [];
      const holes: Manifold[] = [];
      for (const c of kids) {
        const w = worldSolid(c, assets);
        if (w) (c.hole ? holes : solids).push(w);
      }
      if (solids.length === 0) {
        [...holes].forEach((h) => h.delete());
        return null;
      }
      const u = M.union(solids);
      let out = u;
      if (holes.length) {
        const hu = M.union(holes);
        out = u.subtract(hu);
        u.delete();
        hu.delete();
      }
      [...solids, ...holes].forEach((m) => m.delete());
      return out;
    }
  }
  return null;
}

function extrudePolys(polys: Polygons, height: number, fill: 'NonZero' | 'EvenOdd' = 'NonZero'): Manifold | null {
  const cs = new wasm.CrossSection(polys, fill);
  if (cs.isEmpty()) {
    cs.delete();
    return null;
  }
  const out = cs.extrude(Math.max(0.05, height));
  cs.delete();
  return out;
}

/** Imported triangle soup -> Manifold, merging coincident vertices first. */
export function manifoldFromAsset(asset: MeshAsset): Manifold | null {
  const mesh = new wasm.Mesh({
    numProp: 3,
    vertProperties: new Float32Array(asset.positions),
    triVerts: new Uint32Array(asset.indices),
  });
  mesh.merge();
  try {
    const m = new wasm.Manifold(mesh);
    if (m.status() !== 'NoError' || m.isEmpty()) {
      m.delete();
      return null;
    }
    return m;
  } catch {
    return null;
  }
}

const assetOfSolid = (m: Manifold): MeshAsset => {
  const mesh = m.getMesh();
  const np = mesh.numProp;
  const positions: number[] = [];
  for (let i = 0; i < mesh.vertProperties.length; i += np) positions.push(mesh.vertProperties[i], mesh.vertProperties[i + 1], mesh.vertProperties[i + 2]);
  return { positions, indices: Array.from(mesh.triVerts) };
};

/** The node as one plain mesh in its own local space (a group: solids united, holes cut). Null when empty. */
export function nodeAsset(n: SceneNode, assets: DesignDoc['assets']): MeshAsset | null {
  const s = solidOf(n, assets);
  return s && !s.isEmpty() ? assetOfSolid(s) : null;
}

/** Union of many solids at once (much cheaper than adding them one by one). Inputs are not deleted. */
export function unionSolids(list: Manifold[]): Manifold {
  return wasm.Manifold.union(list);
}

const CUT_EPS = 0.01;

/** The side of an object a relief (letters, logo...) can sit on, in the object's own axes. */
export type CutFace = 'top' | 'bottom' | 'front' | 'back' | 'left' | 'right';

export const CUT_FACES: { id: CutFace; label: string; axis: 0 | 1 | 2 }[] = [
  { id: 'top', label: 'Cima', axis: 2 },
  { id: 'bottom', label: 'Baixo', axis: 2 },
  { id: 'front', label: 'Frente', axis: 1 },
  { id: 'back', label: 'Trás', axis: 1 },
  { id: 'left', label: 'Esquerda', axis: 0 },
  { id: 'right', label: 'Direita', axis: 0 },
];

/** Rotation that turns the chosen side to face +Z, so one set of cutting code serves every side. */
function faceTurn(face: CutFace) {
  const rows: Record<CutFace, number[]> = {
    top: [1, 0, 0, 0, 1, 0, 0, 0, 1],
    bottom: [1, 0, 0, 0, -1, 0, 0, 0, -1],
    right: [0, 0, -1, 0, 1, 0, 1, 0, 0],
    left: [0, 0, 1, 0, 1, 0, -1, 0, 0],
    back: [1, 0, 0, 0, 0, -1, 0, 1, 0],
    front: [1, 0, 0, 0, 0, 1, 0, -1, 0],
  };
  const r = rows[face];
  const m = new THREE.Matrix4().set(r[0], r[1], r[2], 0, r[3], r[4], r[5], 0, r[6], r[7], r[8], 0, 0, 0, 0, 1);
  return { to: toMat4(m), back: toMat4(m.clone().invert()) };
}

/**
 * Where a relief starts, seen from the chosen side: among the flat levels facing that side
 * (not the very face nor the far end), the one that cuts the most loose pieces (letters, logo...).
 * Positions are measured along the direction that side faces.
 */
export function suggestCutHeight(n: SceneNode, assets: DesignDoc['assets'], face: CutFace = 'top'): { z: number | null; top: number; bottom: number; count: number; area: number } | null {
  const whole = solidOf(n, assets);
  if (!whole) return null;
  const s = whole.transform(faceTurn(face).to);
  try {
    return suggestInTurned(s);
  } finally {
    s.delete();
  }
}

function suggestInTurned(s: Manifold): { z: number | null; top: number; bottom: number; count: number; area: number } {
  const mesh = s.getMesh();
  const np = mesh.numProp;
  const P = mesh.vertProperties, T = mesh.triVerts;
  const v = (i: number) => [P[T[i] * np], P[T[i] * np + 1], P[T[i] * np + 2]];
  let zmin = Infinity, zmax = -Infinity;
  for (let i = 2; i < P.length; i += np) {
    zmin = Math.min(zmin, P[i]);
    zmax = Math.max(zmax, P[i]);
  }
  const levels = new Map<string, { z: number; area: number }>();
  for (let t = 0; t < T.length; t += 3) {
    const a = v(t), b = v(t + 1), c = v(t + 2);
    if (Math.abs(a[2] - b[2]) > 1e-4 || Math.abs(a[2] - c[2]) > 1e-4) continue;
    const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (cross <= 0) continue; // facing up only
    const k = a[2].toFixed(2);
    const l = levels.get(k) ?? { z: a[2], area: 0 };
    l.area += cross / 2;
    levels.set(k, l);
  }
  const cands = [...levels.values()]
    .filter((l) => l.z > zmin + 0.05 && l.z < zmax - 0.05 && l.area >= 5)
    .sort((p, q) => q.area - p.area)
    .slice(0, 8);
  let best: { z: number; count: number; area: number } | null = null;
  for (const l of cands) {
    // Just above the step: cutting exactly on it leaves slivers of the floor.
    const [top, bottom] = s.splitByPlane([0, 0, 1], l.z + CUT_EPS);
    let count = 0;
    if (!top.isEmpty()) {
      const parts = top.decompose();
      count = parts.length;
      parts.forEach((m) => m.delete());
    }
    top.delete();
    bottom.delete();
    if (!best || count > best.count || (count === best.count && l.area > best.area)) best = { z: l.z + CUT_EPS, count, area: l.area };
  }
  return { z: best && best.count > 0 ? best.z : null, top: zmax, bottom: zmin, count: best?.count ?? 0, area: best?.area ?? 0 };
}

/**
 * Cuts a solid with a horizontal plane (local Z) and splits what is above into its loose
 * pieces (letters, logo...). The first result is everything below; the pieces keep their place.
 * Null when nothing is above the plane.
 */
export function splitAtHeight(n: SceneNode, assets: DesignDoc['assets'], z: number, face: CutFace = 'top'): { base: MeshAsset | null; pieces: MeshAsset[] } | null {
  const whole = solidOf(n, assets);
  if (!whole) return null;
  const { to, back } = faceTurn(face);
  const s = whole.transform(to);
  const [top, bottom] = s.splitByPlane([0, 0, 1], z);
  s.delete();
  // Turn everything back to the object's own axes so the pieces stay where they were.
  const parts = (top.isEmpty() ? [] : top.decompose()).map((m) => {
    const r = m.transform(back);
    m.delete();
    return r;
  });
  top.delete();
  const sorted = parts
    .map((m) => ({ m, x: m.boundingBox().min[0], y: m.boundingBox().min[1] }))
    .sort((p, q) => p.x - q.x || p.y - q.y);
  const pieces = sorted.map((p) => assetOfSolid(p.m));
  const lower = bottom.isEmpty() ? null : bottom.transform(back);
  const base = lower ? assetOfSolid(lower) : null;
  sorted.forEach((p) => p.m.delete());
  lower?.delete();
  bottom.delete();
  return pieces.length ? { base, pieces } : null;
}

/** Area of the upward-facing flat triangles lying at height z (a flat top face seen from +Z). */
function flatAreaAt(s: Manifold, z: number) {
  const mesh = s.getMesh();
  const np = mesh.numProp, P = mesh.vertProperties, T = mesh.triVerts;
  let area = 0;
  for (let t = 0; t < T.length; t += 3) {
    const a = T[t] * np, b = T[t + 1] * np, c = T[t + 2] * np;
    if (Math.abs(P[a + 2] - z) > 1e-3 || Math.abs(P[b + 2] - z) > 1e-3 || Math.abs(P[c + 2] - z) > 1e-3) continue;
    const cross = (P[b] - P[a]) * (P[c + 1] - P[a + 1]) - (P[b + 1] - P[a + 1]) * (P[c] - P[a]);
    if (cross > 0) area += cross / 2;
  }
  return area;
}

/** The side an axis direction points to. */
function faceOfDirection(x: number, y: number, z: number): CutFace {
  const ax = Math.abs(x), ay = Math.abs(y), az = Math.abs(z);
  if (az >= ax && az >= ay) return z > 0 ? 'top' : 'bottom';
  if (ay >= ax) return y > 0 ? 'back' : 'front';
  return x > 0 ? 'right' : 'left';
}

/**
 * Splits every flat outer face of a solid into its own thin part (a cube gives six faces and a core), so each
 * face can have its own colour. Where two faces meet, the skins are cut along the 45° diagonal (like a picture
 * frame): the outside of each face is then one single colour, with no strip of the neighbour's colour.
 */
export function splitFaces(n: SceneNode, assets: DesignDoc['assets'], skin = 1): { faces: { face: CutFace; asset: MeshAsset }[]; core: MeshAsset | null } | null {
  const whole = solidOf(n, assets);
  if (!whole) return null;
  // Which sides have a real flat face with room for a skin.
  const info = new Map<CutFace, { turned: Manifold; lo: number[]; hi: number[]; back: ReturnType<typeof faceTurn>['back'] }>();
  for (const f of CUT_FACES) {
    const { to, back } = faceTurn(f.id);
    const turned = whole.transform(to);
    const bb = turned.boundingBox();
    if (bb.max[2] - bb.min[2] > skin * 2 + 0.01 && flatAreaAt(turned, bb.max[2]) >= 5) info.set(f.id, { turned, lo: bb.min, hi: bb.max, back });
    else turned.delete();
  }
  const faces: { face: CutFace; asset: MeshAsset }[] = [];
  const cutters: Manifold[] = [];
  for (const [id, f] of info) {
    // The neighbours at the four edges of this face: a skin is cut diagonally only against a neighbour that is peeled too.
    const bk = f.back as unknown as number[];
    const nb = (col: number, sign: number) => info.has(faceOfDirection(sign * bk[col * 4], sign * bk[col * 4 + 1], sign * bk[col * 4 + 2]));
    const [x0, y0, z1] = [f.lo[0], f.lo[1], f.hi[2]];
    const [x1, y1] = [f.hi[0], f.hi[1]];
    const k = (has: boolean) => (has ? skin : 0);
    const low = z1 - skin;
    const frustum = wasm.Manifold.hull([
      [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1],
      [x0 + k(nb(0, -1)), y0 + k(nb(1, -1)), low], [x1 - k(nb(0, 1)), y0 + k(nb(1, -1)), low],
      [x1 - k(nb(0, 1)), y1 - k(nb(1, 1)), low], [x0 + k(nb(0, -1)), y1 - k(nb(1, 1)), low],
    ]);
    const wedge = f.turned.intersect(frustum);
    if (!wedge.isEmpty()) {
      const out = wedge.transform(f.back);
      faces.push({ face: id, asset: assetOfSolid(out) });
      out.delete();
    }
    cutters.push(frustum.transform(f.back));
    wedge.delete();
    frustum.delete();
    f.turned.delete();
  }
  if (!faces.length) {
    cutters.forEach((c) => c.delete());
    return null;
  }
  const all = wasm.Manifold.union(cutters);
  cutters.forEach((c) => c.delete());
  const rest = whole.subtract(all);
  all.delete();
  const core = rest.isEmpty() ? null : assetOfSolid(rest);
  rest.delete();
  return { faces, core };
}

/** True when the 2D outline produces a non-empty region. */
export function polygonsArea(polys: Polygons) {
  const cs: CrossSection = new wasm.CrossSection(polys, 'NonZero');
  const a = cs.area();
  cs.delete();
  return a;
}

export function toBufferGeometry(m: Manifold): THREE.BufferGeometry {
  const mesh = m.getMesh();
  const g = new THREE.BufferGeometry();
  const np = mesh.numProp;
  const pos = new Float32Array((mesh.vertProperties.length / np) * 3);
  for (let i = 0, j = 0; i < mesh.vertProperties.length; i += np, j += 3) {
    pos[j] = mesh.vertProperties[i];
    pos[j + 1] = mesh.vertProperties[i + 1];
    pos[j + 2] = mesh.vertProperties[i + 2];
  }
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setIndex(new THREE.BufferAttribute(mesh.triVerts, 1));
  // Smooth curved surfaces, keep crisp edges where faces meet at > 30 deg.
  const creased = toCreasedNormals(g, THREE.MathUtils.degToRad(30));
  g.dispose();
  creased.computeBoundingBox();
  creased.computeBoundingSphere();
  return creased;
}

/** Render geometry of a node in local space (cached by shape key). */
export function renderGeometry(n: SceneNode, assets: DesignDoc['assets']): THREE.BufferGeometry | null {
  const key = shapeKey(n, assets);
  const hit = meshCache.get(key);
  if (hit) return hit;
  const s = solidOf(n, assets);
  if (!s) return null;
  const g = toBufferGeometry(s);
  cachePut(meshCache, key, g, (x) => x.dispose());
  return g;
}

// ---------- colour pieces ----------

/**
 * One colour of an object. A group keeps the colour of every child: the group
 * is split into pieces (one per colour) that fit together without overlapping.
 */
export interface Piece {
  color: string;
  /** Filament (core/filaments.ts) the piece is painted with, if any. */
  filament?: string;
  /** Solid in the node's local space. Owned by the cache: never delete it. */
  solid: Manifold;
}

/** Colours and filaments of the solid leaves of a node, in order (cache key). */
export function colorSig(n: SceneNode): string {
  if (n.kind !== 'group') return `${n.color}/${n.filament ?? ''}`;
  return (n.children ?? []).filter((c) => !c.hidden && !c.hole).map(colorSig).join(';');
}

const piecesCache = new Map<string, Piece[]>();
const pieceMeshCache = new Map<string, { geometry: THREE.BufferGeometry; color: string; filament?: string }[]>();

const boxesOverlap = (a: { min: number[]; max: number[] }, b: { min: number[]; max: number[] }) =>
  a.min[0] <= b.max[0] && a.max[0] >= b.min[0] && a.min[1] <= b.max[1] && a.max[1] >= b.min[1] && a.min[2] <= b.max[2] && a.max[2] >= b.min[2];

/**
 * Colour pieces of a node in its local space. Where solids of different colours
 * overlap, the one listed later wins (it is "on top"); holes cut every piece.
 * Pieces of the same colour are united. The union of all pieces equals the node's
 * solid. The result is cached: do not delete the solids.
 */
export function piecesOf(n: SceneNode, assets: DesignDoc['assets']): Piece[] {
  if (n.kind !== 'group') {
    const s = solidOf(n, assets);
    return s ? [{ color: n.color, filament: n.filament, solid: s }] : [];
  }
  const key = `${shapeKey(n, assets)}#${colorSig(n)}`;
  const hit = piecesCache.get(key);
  if (hit) return hit;

  const M = wasm.Manifold;
  const items: { color: string; filament?: string; solid: Manifold }[] = [];
  const holes: Manifold[] = [];
  for (const c of (n.children ?? []).filter((x) => !x.hidden)) {
    if (c.hole) {
      const w = worldSolid(c, assets);
      if (w) holes.push(w);
      continue;
    }
    const m = toMat4(nodeMatrix(c));
    for (const p of piecesOf(c, assets)) items.push({ color: p.color, filament: p.filament, solid: p.solid.transform(m) });
  }
  const holeUnion = holes.length ? M.union(holes) : null;
  holes.forEach((h) => h.delete());
  const holeBox = holeUnion?.boundingBox();

  // Later items win over earlier ones where they overlap.
  const original = items.map((it) => it.solid);
  const boxes = original.map((o) => o.boundingBox());
  const keys = items.map((it) => `${it.color.toLowerCase()}|${it.filament ?? ''}`);
  const cut: { color: string; filament?: string; solid: Manifold }[] = [];
  items.forEach((it, i) => {
    let s = it.solid;
    const sBox = s.boundingBox();
    // Cut every overlapping later item at once: one batched union is far cheaper than many subtractions.
    const over: Manifold[] = [];
    // Items of the same colour are united afterwards anyway, so only other colours need cutting.
    for (let j = i + 1; j < original.length; j++) if (keys[j] !== keys[i] && boxesOverlap(sBox, boxes[j])) over.push(original[j]);
    if (over.length) {
      const top = over.length === 1 ? over[0] : M.union(over);
      s = s.subtract(top);
      if (top !== over[0]) top.delete();
    }
    if (holeUnion && holeBox && boxesOverlap(sBox, holeBox)) {
      const next = s.subtract(holeUnion);
      if (s !== it.solid) s.delete();
      s = next;
    }
    if (s !== it.solid) it.solid.delete();
    if (s.isEmpty()) s.delete();
    else cut.push({ color: it.color, filament: it.filament, solid: s });
  });
  holeUnion?.delete();
  // `original` entries were deleted above when replaced; those that survived are in `cut`.

  // Unite pieces of the same colour.
  const byColor = new Map<string, { color: string; filament?: string; list: Manifold[] }>();
  for (const p of cut) {
    const k = `${p.color.toLowerCase()}|${p.filament ?? ''}`;
    const e = byColor.get(k) ?? { color: p.color, filament: p.filament, list: [] };
    e.list.push(p.solid);
    byColor.set(k, e);
  }
  const pieces: Piece[] = [...byColor.values()].map((e) => {
    if (e.list.length === 1) return { color: e.color, filament: e.filament, solid: e.list[0] };
    const u = M.union(e.list);
    e.list.forEach((s) => s.delete());
    return { color: e.color, filament: e.filament, solid: u };
  });
  cachePut(piecesCache, key, pieces, (ps) => ps.forEach((p) => p.solid.delete()));
  return pieces;
}

/** Render geometry of each colour piece of a group (local space). */
export function renderPieces(n: SceneNode, assets: DesignDoc['assets']) {
  const key = `${shapeKey(n, assets)}#${colorSig(n)}`;
  const hit = pieceMeshCache.get(key);
  if (hit) return hit;
  const list = piecesOf(n, assets).map((p) => ({ geometry: toBufferGeometry(p.solid), color: p.color, filament: p.filament }));
  cachePut(pieceMeshCache, key, list, (l) => l.forEach((x) => x.geometry.dispose()));
  return list;
}

/** Fallback render of imported meshes that are not closed solids. */
export function rawAssetGeometry(asset: MeshAsset) {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(asset.positions, 3));
  g.setIndex(asset.indices);
  const c = toCreasedNormals(g, THREE.MathUtils.degToRad(30));
  c.computeBoundingBox();
  return c;
}

/** Axis-aligned bounds of a node in world space (uses the exact solid). */
export function worldBounds(n: SceneNode, assets: DesignDoc['assets']): THREE.Box3 | null {
  const gs = boundGeometries(n, assets);
  if (!gs.length) {
    const raw = rawBox(n, assets);
    return raw ? raw.clone().applyMatrix4(nodeMatrix(n)) : null;
  }
  // Exact bounds: transform every vertex (a rotated local box would be loose).
  const m = nodeMatrix(n);
  const box = new THREE.Box3();
  const v = new THREE.Vector3();
  for (const g of gs) {
    const pos = g.getAttribute('position');
    for (let i = 0; i < pos.count; i++) box.expandByPoint(v.fromBufferAttribute(pos, i).applyMatrix4(m));
  }
  return box;
}

/** Union of every visible, non-hole top-level node, for export. Caller deletes. */
export function exportSolid(doc: DesignDoc, onlyIds?: Set<string>): Manifold | null {
  const parts: Manifold[] = [];
  for (const n of doc.nodes) {
    if (n.hidden || n.hole) continue;
    if (onlyIds && !onlyIds.has(n.id)) continue;
    const w = worldSolid(n, doc.assets);
    if (w) parts.push(w);
  }
  if (!parts.length) return null;
  const u = wasm.Manifold.union(parts);
  parts.forEach((p) => p.delete());
  return u;
}

/** Triangles in world space (the layout of a Manifold mesh with 3 properties per vertex). */
export interface RawMesh {
  numProp: number;
  vertProperties: Float32Array;
  triVerts: Uint32Array;
}

/**
 * World-space triangles of an imported mesh that is not a closed solid (so it has no Manifold).
 * Returns null for anything else.
 */
export function openMesh(n: SceneNode, assets: DesignDoc['assets']): RawMesh | null {
  if (n.kind !== 'mesh') return null;
  const asset = assets[String(n.params.asset)];
  if (!asset) return null;
  const local = solidOf(n, assets);
  if (local) return null;
  const m = nodeMatrix(n);
  const src = asset.positions;
  const out = new Float32Array(src.length);
  const v = new THREE.Vector3();
  for (let i = 0; i < src.length; i += 3) {
    v.set(src[i], src[i + 1], src[i + 2]).applyMatrix4(m);
    out[i] = v.x;
    out[i + 1] = v.y;
    out[i + 2] = v.z;
  }
  return { numProp: 3, vertProperties: out, triVerts: new Uint32Array(asset.indices) };
}

/** Visible open meshes of the scene (for export). */
export function openMeshes(doc: DesignDoc, onlyIds?: Set<string>): RawMesh[] {
  const out: RawMesh[] = [];
  for (const n of doc.nodes) {
    if (n.hidden || n.hole || (onlyIds && !onlyIds.has(n.id))) continue;
    const m = openMesh(n, doc.assets);
    if (m) out.push(m);
  }
  return out;
}

export const manifoldApi = () => wasm;

export function decompose(m: THREE.Matrix4): Pick<SceneNode, 'position' | 'rotation' | 'scale'> {
  const p = new THREE.Vector3();
  const q = new THREE.Quaternion();
  const s = new THREE.Vector3();
  m.decompose(p, q, s);
  const e = new THREE.Euler().setFromQuaternion(q, 'XYZ');
  const r = (v: number, k = 1e4) => Math.round(v * k) / k;
  return {
    position: [r(p.x), r(p.y), r(p.z)],
    rotation: [e.x, e.y, e.z].map((a) => r(THREE.MathUtils.radToDeg(a), 1e3)) as Vec3,
    scale: [r(s.x), r(s.y), r(s.z)],
  };
}

/** Geometry bounds of a node in its own local space (before its scale). */
const rawBoxes = new WeakMap<object, THREE.Box3>();

/** Box of an imported mesh that is not a closed solid (no Manifold for it), so it can still be selected and resized. */
function rawBox(n: SceneNode, assets: DesignDoc['assets']): THREE.Box3 | null {
  if (n.kind !== 'mesh') return null;
  const asset = assets[String(n.params.asset)];
  if (!asset) return null;
  let box = rawBoxes.get(asset);
  if (!box) {
    box = new THREE.Box3();
    const p = asset.positions;
    for (let i = 0; i < p.length; i += 3) box.expandByPoint(new THREE.Vector3(p[i], p[i + 1], p[i + 2]));
    rawBoxes.set(asset, box);
  }
  return box;
}

/**
 * Meshes that together fill the node, for measuring it. A solid group is measured through its colour
 * pieces, which the viewport builds anyway; uniting the whole group again would double the work.
 */
function boundGeometries(n: SceneNode, assets: DesignDoc['assets']): THREE.BufferGeometry[] {
  if (n.kind === 'group' && !n.hole) {
    const pieces = renderPieces(n, assets);
    if (pieces.length) return pieces.map((p) => p.geometry);
  }
  const g = renderGeometry(n, assets);
  return g ? [g] : [];
}

export function localBox(n: SceneNode, assets: DesignDoc['assets']): THREE.Box3 | null {
  const gs = boundGeometries(n, assets);
  if (!gs.length) return rawBox(n, assets);
  const box = new THREE.Box3();
  for (const g of gs) {
    if (!g.boundingBox) g.computeBoundingBox();
    box.union(g.boundingBox!);
  }
  return box;
}

/**
 * New transform after multiplying the node's scale by `k` per local axis,
 * keeping `fixed` (a point in local, unscaled coordinates) where it is.
 */
export function resizedTransform(n: SceneNode, k: Vec3, fixed: THREE.Vector3) {
  const R = new THREE.Matrix4().makeRotationFromEuler(new THREE.Euler(...(n.rotation.map(THREE.MathUtils.degToRad) as Vec3), 'XYZ'));
  const s0 = new THREE.Vector3(...n.scale);
  const s1 = s0.clone().multiply(new THREE.Vector3(...k));
  const world = fixed.clone().multiply(s0).applyMatrix4(R).add(new THREE.Vector3(...n.position));
  const t1 = world.sub(fixed.clone().multiply(s1).applyMatrix4(R));
  const r = (v: number) => Math.round(v * 1e4) / 1e4;
  return {
    position: [r(t1.x), r(t1.y), r(t1.z)] as Vec3,
    rotation: [...n.rotation] as Vec3,
    scale: [r(s1.x), r(s1.y), r(s1.z)] as Vec3,
  };
}
