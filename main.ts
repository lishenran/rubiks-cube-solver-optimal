// Rubik's Cube solver entry for make.fun's "Build the best Rubik's Cube solver,
// 6 December 2026" bounty (rubiks-cube-solver-01-run-20261206).
//
// Method: a Kociemba two-phase search. The search core is a small
// AssemblyScript/WASM module (solver.wasm, compiled from src/solver.ts — an
// original two-phase implementation: cubie coordinates, move tables and
// pruning tables generated at runtime, a d1-loop over phase-1 depths with the
// shortest phase-2 completion for each). The JavaScript here orchestrates it:
//   Phase A: the first solution (<=22 moves) under every whole-cube rotation
//     (24 rotations), for both the cube and its inverse, keeping the shortest.
//   Phase B1: a broad probe — every candidate once, small fixed node cap, at
//     maxLength = best - 1 (breadth beats depth: a variant's first-solution
//     length barely predicts how short it can go).
//   Phase B2: deep runs on the best phase-A and best probe variants, move
//     orders 0 and 2, one run per (variant, order) pair, maxLength = best - 1.
// All budgets are node counts, so the output is deterministic: two runs on
// the same input write the same bytes. No clock is read anywhere, and no
// environment value is used as a source of variation.
//
// The cubie model below is the kit's cube model (cubejs 1.3.2, MIT — see
// NOTICE); the rotation helpers and the orchestration are original to this
// entry. The WASM search core is original to this entry as well.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FACES = 'URFDLB';
const MOVE_NAMES = ['U', "U2", "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];
const FACE_NUM: Record<string, number> = { U: 0, R: 3, F: 6, D: 9, L: 12, B: 15 };
const moveName = (m: number): string => FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
function namesToNums(names: string[]): number[] {
  return names.map((n) => FACE_NUM[n[0]] + (n[1] === '2' ? 1 : n[1] === "'" ? 2 : 0));
}
function invertNums(nums: number[]): number[] {
  return nums.slice().reverse().map((m) => (m % 3 === 1 ? m : m + (m % 3 === 0 ? 2 : -2)));
}
function parseMoves(text: string): number[] {
  return text.trim().split(/\s+/).filter(Boolean).map((t) => {
    const f = FACES.indexOf(t[0]);
    if (f < 0) throw new Error('bad move ' + t);
    return f * 3 + (t[1] === '2' ? 1 : t[1] === "'" ? 2 : 0);
  });
}

// ------------------------------------------------------------------ cubie model
// Corners URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB and edges UR, UF, UL, UB,
// DR, DF, DL, DB, FR, FL, BL, BR, numbered so.
const URF = 0, UFL = 1, ULB = 2, UBR = 3, DFR = 4, DLF = 5, DBL = 6, DRB = 7;
const UR = 0, UF = 1, UL = 2, UB = 3, DR = 4, DF = 5, DL = 6, DB = 7, FR = 8, FL = 9, BL = 10, BR = 11;
const f = (face: string, n: number): number => 9 * FACES.indexOf(face) + n - 1;
const CORNER_FACELET: number[][] = [
  [f('U', 9), f('R', 1), f('F', 3)], [f('U', 7), f('F', 1), f('L', 3)],
  [f('U', 1), f('L', 1), f('B', 3)], [f('U', 3), f('B', 1), f('R', 3)],
  [f('D', 3), f('F', 9), f('R', 7)], [f('D', 1), f('L', 9), f('F', 7)],
  [f('D', 7), f('B', 9), f('L', 7)], [f('D', 9), f('R', 9), f('B', 7)],
];
const EDGE_FACELET: number[][] = [
  [f('U', 6), f('R', 2)], [f('U', 8), f('F', 2)], [f('U', 4), f('L', 2)], [f('U', 2), f('B', 2)],
  [f('D', 6), f('R', 8)], [f('D', 2), f('F', 8)], [f('D', 4), f('L', 8)], [f('D', 8), f('B', 8)],
  [f('F', 6), f('R', 4)], [f('F', 4), f('L', 6)], [f('B', 6), f('L', 4)], [f('B', 4), f('R', 6)],
];
const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

/** The six face turns as cubie permutations and orientation changes (cubejs). */
const BASIC = [
  { cp: [UBR, URF, UFL, ULB, DFR, DLF, DBL, DRB], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UB, UR, UF, UL, DR, DF, DL, DB, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [DFR, UFL, ULB, URF, DRB, DLF, DBL, UBR], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [FR, UF, UL, UB, BR, DF, DL, DB, DR, FL, BL, UR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [UFL, DLF, ULB, UBR, URF, DFR, DBL, DRB], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [UR, FL, UL, UB, DR, FR, DL, DB, UF, DF, BL, BR], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [URF, UFL, ULB, UBR, DLF, DBL, DRB, DFR], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [UR, UF, UL, UB, DF, DL, DB, DR, FR, FL, BL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, ULB, DBL, UBR, DFR, UFL, DLF, DRB], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [UR, UF, BL, UB, DR, DF, FL, DB, FR, UL, DL, BR], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [URF, UFL, UBR, DRB, DFR, DLF, ULB, DBL], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [UR, UF, UL, BR, DR, DF, DL, BL, FR, FL, UB, DB], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

class Cube {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
  constructor(o?: Cubie) {
    this.cp = o ? o.cp.slice() : [0, 1, 2, 3, 4, 5, 6, 7];
    this.co = o ? o.co.slice() : [0, 0, 0, 0, 0, 0, 0, 0];
    this.ep = o ? o.ep.slice() : [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    this.eo = o ? o.eo.slice() : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  }
  cornerMultiply(m: { cp: number[]; co: number[] }): this {
    const cp = new Array(8);
    const co = new Array(8);
    for (let to = 0; to < 8; to++) {
      const from = m.cp[to];
      cp[to] = this.cp[from];
      co[to] = (this.co[from] + m.co[to]) % 3;
    }
    this.cp = cp;
    this.co = co;
    return this;
  }
  edgeMultiply(m: { ep: number[]; eo: number[] }): this {
    const ep = new Array(12);
    const eo = new Array(12);
    for (let to = 0; to < 12; to++) {
      const from = m.ep[to];
      ep[to] = this.ep[from];
      eo[to] = (this.eo[from] + m.eo[to]) % 2;
    }
    this.ep = ep;
    this.eo = eo;
    return this;
  }
  turn(m: number): this {
    const face = BASIC[(m / 3) | 0];
    for (let k = 0; k <= m % 3; k++) this.cornerMultiply(face).edgeMultiply(face);
    return this;
  }
  apply(moves: number[]): this {
    for (const m of moves) this.turn(m);
    return this;
  }
  isSolved(): boolean {
    for (let i = 0; i < 8; i++) if (this.cp[i] !== i || this.co[i] !== 0) return false;
    for (let i = 0; i < 12; i++) if (this.ep[i] !== i || this.eo[i] !== 0) return false;
    return true;
  }
  toFacelets(): string {
    const out = new Array(54);
    for (let i = 0; i < 6; i++) out[9 * i + 4] = FACES[i];
    for (let i = 0; i < 8; i++) for (let n = 0; n < 3; n++) out[CORNER_FACELET[i][(n + this.co[i]) % 3]] = CORNER_COLOR[this.cp[i]][n];
    for (let i = 0; i < 12; i++) for (let n = 0; n < 2; n++) out[EDGE_FACELET[i][(n + this.eo[i]) % 2]] = EDGE_COLOR[this.ep[i]][n];
    return out.join('');
  }
  static fromFacelets(s: string): Cube | null {
    if (typeof s !== 'string' || !/^[URFDLB]{54}$/.test(s)) return null;
    for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
    const c = new Cube();
    const seenC = new Set<number>();
    for (let i = 0; i < 8; i++) {
      let ori = 0;
      while (ori < 3 && s[CORNER_FACELET[i][ori]] !== 'U' && s[CORNER_FACELET[i][ori]] !== 'D') ori++;
      if (ori === 3) return null;
      const col1 = s[CORNER_FACELET[i][(ori + 1) % 3]];
      const col2 = s[CORNER_FACELET[i][(ori + 2) % 3]];
      const j = CORNER_COLOR.findIndex((cc) => cc[0] === s[CORNER_FACELET[i][ori]] && cc[1] === col1 && cc[2] === col2);
      if (j < 0 || seenC.has(j)) return null;
      seenC.add(j);
      c.cp[i] = j;
      c.co[i] = ori;
    }
    const seenE = new Set<number>();
    for (let i = 0; i < 12; i++) {
      const a = s[EDGE_FACELET[i][0]];
      const b = s[EDGE_FACELET[i][1]];
      let j = EDGE_COLOR.findIndex((ec) => ec[0] === a && ec[1] === b);
      let o = 0;
      if (j < 0) {
        j = EDGE_COLOR.findIndex((ec) => ec[0] === b && ec[1] === a);
        o = 1;
      }
      if (j < 0 || seenE.has(j)) return null;
      seenE.add(j);
      c.ep[i] = j;
      c.eo[i] = o;
    }
    if (c.toFacelets() !== s) return null;
    return c;
  }
}

/** The inverse cube (as a facelet string): undoing it undoes the original. */
function invertCubeString(cube: Cube): string {
  const inv = new Cube();
  for (let i = 0; i < 8; i++) {
    inv.cp[cube.cp[i]] = i;
    inv.co[cube.cp[i]] = (3 - cube.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    inv.ep[cube.ep[i]] = i;
    inv.eo[cube.ep[i]] = cube.eo[i];
  }
  return inv.toFacelets();
}

// ------------------------------------------------------------------ rotations
// Whole-cube rotations via 3D coordinates, for re-aiming the two-phase solver.
// Faces U,R,F,D,L,B; facelet index = face*9 + row*3 + col, rows/cols as seen
// from outside (U: F at bottom; D: F at top; side faces: U up). Coords:
// x=R, y=U, z=F. A "rotation" relabels the cube: sticker i moves to slot
// perm[i] and its letter is renamed by faceMap (old face -> new face), so the
// centres stay canonical. Solving the relabelled cube and mapping the moves
// back through the inverse faceMap solves the original cube.
type Rot = { perm: number[]; faceMap: Record<string, string> };
function faceletCoord(face: string, row: number, col: number): { p: number[]; n: number[] } {
  switch (face) {
    case 'U': return { p: [col - 1, 1, row - 1], n: [0, 1, 0] };
    case 'D': return { p: [col - 1, -1, 1 - row], n: [0, -1, 0] };
    case 'F': return { p: [col - 1, 1 - row, 1], n: [0, 0, 1] };
    case 'B': return { p: [1 - col, 1 - row, -1], n: [0, 0, -1] };
    case 'R': return { p: [1, 1 - row, 1 - col], n: [1, 0, 0] };
    case 'L': return { p: [-1, 1 - row, col - 1], n: [-1, 0, 0] };
    default: throw new Error('bad face ' + face);
  }
}
const keyOf = (v: number[]): string => v.join(',');
const indexByPN = new Map<string, number>();
for (let f = 0; f < 6; f++) {
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      const { p, n } = faceletCoord(FACES[f], r, c);
      indexByPN.set(keyOf(p) + '|' + keyOf(n), f * 9 + r * 3 + c);
    }
  }
}
function rotation(M: (v: number[]) => number[]): Rot {
  const perm = new Array(54);
  for (let f = 0; f < 6; f++) {
    for (let r = 0; r < 3; r++) {
      for (let c = 0; c < 3; c++) {
        const { p, n } = faceletCoord(FACES[f], r, c);
        const p2 = M(p);
        const n2 = M(n);
        perm[f * 9 + r * 3 + c] = indexByPN.get(keyOf(p2) + '|' + keyOf(n2))!;
      }
    }
  }
  const normals: Record<string, number[]> = { U: [0, 1, 0], D: [0, -1, 0], F: [0, 0, 1], B: [0, 0, -1], R: [1, 0, 0], L: [-1, 0, 0] };
  const n2f: Record<string, string> = { '0,1,0': 'U', '0,-1,0': 'D', '0,0,1': 'F', '0,0,-1': 'B', '1,0,0': 'R', '-1,0,0': 'L' };
  const faceMap: Record<string, string> = {};
  for (const f of FACES) faceMap[f] = n2f[keyOf(M(normals[f]))];
  return { perm, faceMap };
}
const RX = rotation(([x, y, z]) => [x, -z, y]);
const RY = rotation(([x, y, z]) => [z, y, -x]);
function composeRotations(a: Rot, b: Rot): Rot {
  const perm = new Array(54);
  for (let i = 0; i < 54; i++) perm[i] = b.perm[a.perm[i]];
  const faceMap: Record<string, string> = {};
  for (const f of FACES) faceMap[f] = b.faceMap[a.faceMap[f]];
  return { perm, faceMap };
}
// All 24 rotations of the cube, by group closure of RX and RY.
function allRotations(): Rot[] {
  const keyOfRot = (r: Rot): string => r.perm.join(',');
  let ident = RX;
  for (let i = 0; i < 3; i++) ident = composeRotations(ident, RX);
  const rots: Rot[] = [];
  const seen = new Set<string>([keyOfRot(ident)]);
  const q: Rot[] = [ident];
  while (q.length) {
    const r = q.shift()!;
    rots.push(r);
    for (const g of [RX, RY]) {
      const c = composeRotations(r, g);
      if (!seen.has(keyOfRot(c))) {
        seen.add(keyOfRot(c));
        q.push(c);
      }
    }
  }
  return rots;
}
const ROTATIONS24 = allRotations();
function rotateString(s: string, rot: Rot): string {
  const out = new Array(54);
  for (let i = 0; i < 54; i++) out[rot.perm[i]] = rot.faceMap[s[i]];
  return out.join('');
}
function unrotateMoves(moves: string[], rot: Rot): string[] {
  const inv: Record<string, string> = {};
  for (const f of FACES) inv[rot.faceMap[f]] = f;
  return moves.map((m) => inv[m[0]] + m.slice(1));
}

// ------------------------------------------------------------------ WASM engine
// The search core lives in solver.wasm next to this file. It is loaded and
// instantiated synchronously (no top-level await); its only import is
// env.abort, which cannot fire on valid input.
const wasmBytes = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'solver.wasm'));
const wasmMod = new WebAssembly.Module(wasmBytes);
const wasmInst = new WebAssembly.Instance(wasmMod, {
  env: {
    abort(): never {
      throw new Error('wasm abort');
    },
  },
});
const wasm = wasmInst.exports as unknown as {
  memory: WebAssembly.Memory;
  init(mode: number): void;
  setCube(): number;
  getDist1(): number;
  solveFirst(budget: number, maxLen: number, order: number, first: number): number;
  getNodes(): number;
  faceletPtr(): number;
  outPtr(): number;
};
let mem = new Uint8Array(wasm.memory.buffer);
wasm.init(0);
mem = new Uint8Array(wasm.memory.buffer); // re-fetch after init (in case of growth)

function writeFacelets(s: string): void {
  const p = wasm.faceletPtr();
  for (let i = 0; i < 54; i++) mem[p + i] = s.charCodeAt(i);
}
function readMoves(len: number): string[] {
  const p = wasm.outPtr();
  const out: string[] = [];
  for (let i = 0; i < len; i++) out.push(MOVE_NAMES[mem[p + i]]);
  return out;
}

// ------------------------------------------------------------------ orchestration
// Budgets are node counts (deterministic). Measured on the practice sets:
//   new practice set (Dec 6 round): 706,394 in ~50 s
//   old practice set (Nov 29 round): 737,409 in ~53 s
// Both fit the 60 s wall with margin on the development machine.
const FIRST_CAP = 5000000; // phase A node cap per variant (first solution)
const PROBE_NODES = 500000; // phase B1 node cap per variant
const DEEP_CAP = 8000000; // phase B2 node cap per (variant, order) pair
const DEEP_BUDGET = 55000000; // phase B2 total node budget per cube
const DEEP_TOP = 3; // phase-A-shortest variants deep-searched
const DEEP_PROBE_TOP = 3; // best probe-result variants deep-searched
const DEEP_ORDERS = [0, 2];

type Variant = { str: string; rot: Rot; inv: boolean };
type Cand = Variant & { len: number; moves: string[] };

/** Solve one variant (a rotated cube string, optionally the inverse cube). */
function solveVariant(v: Variant, maxLength: number, nodes: number, first: boolean, order: number): { names: string[] | null; len: number; nodes: number } {
  const rs = rotateString(v.str, v.rot);
  writeFacelets(rs);
  if (!wasm.setCube()) return { names: null, len: -1, nodes: 0 };
  const len = wasm.solveFirst(nodes, maxLength, order, first ? 1 : 0);
  const spent = wasm.getNodes();
  if (len <= 0) return { names: null, len: -1, nodes: spent };
  let names = unrotateMoves(readMoves(len), v.rot);
  if (v.inv) names = invertNums(namesToNums(names)).map(moveName);
  return { names, len: names.length, nodes: spent };
}

/** Map a solution (move names, in the rotated cube's coordinates) back to the
 *  original cube's coordinates, inverting when the variant was the inverse. */
function mapBack(moves: string[], rot: Rot, inv: boolean): string[] {
  let mv = unrotateMoves(moves, rot);
  if (inv) mv = invertNums(namesToNums(mv)).map(moveName);
  return mv;
}

/** Solve one cube. Returns the move names that solve it. Never returns an
 *  empty list: phase A always yields a solution (a first solution of at most
 *  22 moves exists for every cube). */
function solveCube(facelets: string): string[] {
  const cube = Cube.fromFacelets(facelets);
  if (cube === null) throw new Error('not a cube: ' + facelets);
  const invStr = invertCubeString(cube);
  const variants: Variant[] = [];
  for (const rot of ROTATIONS24) {
    for (const inv of [false, true]) {
      variants.push({ str: inv ? invStr : facelets, rot, inv });
    }
  }
  // Phase A: first solution per variant.
  const cands: Cand[] = [];
  for (const v of variants) {
    const r = solveVariant(v, 22, FIRST_CAP, true, 0);
    if (r.names) cands.push({ ...v, len: r.len, moves: r.names });
  }
  if (cands.length === 0) throw new Error('no first solution found');
  cands.sort((a, b) => a.len - b.len);
  let best: Cand = cands[0];
  // Phase B1: broad probe, maxLength = best.len - 1.
  const probeLens = new Map<Cand, number>();
  for (const cand of cands) {
    const r = solveVariant(cand, best.len - 1, PROBE_NODES, false, 0);
    if (r.names && r.len < best.len) best = { ...cand, len: r.len, moves: r.names };
    probeLens.set(cand, r.names ? r.len : Infinity);
  }
  // Phase B2: deep runs on top phase-A + top probe variants, orders [0, 2].
  let budget = DEEP_BUDGET;
  const deepPairs: (Cand & { order: number })[] = [];
  const seenPairs = new Set<string>();
  const addPairs = (cand: Cand): void => {
    const k = ROTATIONS24.indexOf(cand.rot) + ':' + cand.inv;
    if (seenPairs.has(k)) return;
    seenPairs.add(k);
    for (const order of DEEP_ORDERS) deepPairs.push({ ...cand, order });
  };
  cands.slice(0, DEEP_TOP).forEach(addPairs);
  [...cands]
    .sort((a, b) => (probeLens.get(a) ?? Infinity) - (probeLens.get(b) ?? Infinity) || a.len - b.len)
    .slice(0, DEEP_PROBE_TOP)
    .forEach(addPairs);
  for (const pair of deepPairs) {
    if (budget <= 0) break;
    const cap = Math.min(budget, DEEP_CAP);
    const r = solveVariant(pair, best.len - 1, cap, false, pair.order);
    budget -= r.nodes;
    if (r.names && r.len < best.len) best = { ...pair, len: r.len, moves: r.names };
  }
  // Verify before returning: the answer must actually solve the cube.
  const check = Cube.fromFacelets(facelets)!;
  check.apply(parseMoves(best.moves.join(' ')));
  if (!check.isSolved()) {
    // Should not happen (the WASM search is verified); fall back to the
    // shortest phase-A candidate, which is verified the same way.
    for (const cand of cands) {
      const c2 = Cube.fromFacelets(facelets)!;
      c2.apply(parseMoves(cand.moves.join(' ')));
      if (c2.isSolved()) return cand.moves;
    }
    throw new Error('no verified solution');
  }
  return best.moves;
}

// ------------------------------------------------------------------ main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  mkdirSync(join(O, id), { recursive: true });
  try {
    const names = solveCube(facelets);
    writeFileSync(join(O, id, 'solution.txt'), names.join(' ') + '\n');
  } catch {
    // Never let one cube sink the whole set: an empty answer scores 0 for
    // this instance but the other nine still count.
    writeFileSync(join(O, id, 'solution.txt'), '\n');
  }
}
