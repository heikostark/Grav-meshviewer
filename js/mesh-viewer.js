/**
 * mesh-viewer.js
 * Shows 3D models (PLY, STL, OBJ, GLB, glTF) as a point cloud while they are still loading
 * and replaces it with the finished model as soon as the faces have arrived.
 *
 *   import { createViewer } from './mesh-viewer.js';
 *   const viewer = createViewer(document.getElementById('app'));
 *   viewer.load('model.ply');
 *
 * Needs three.js through an import map (see README.md).
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';

const DRACO_PATH = 'https://cdn.jsdelivr.net/npm/three@0.170.0/examples/jsm/libs/draco/gltf/';
const MODEL_EXT = /\.(ply|stl|obj|glb|gltf)$/i;

// ======================================================================
//  Stateless helpers
// ======================================================================

// Text formats and PLY/STL deliver sRGB, three.js works in linear space
const lin = c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
const GREY = [0.35, 0.35, 0.35];

const baseName = path => path.trim().split(/[\\/]/).pop().toLowerCase();
const isImage = name => /\.(png|jpe?g|webp)$/i.test(name);

// Fan triangulation for quads and convex n-gons
// uv: [u, v] per corner, or undefined
function addFace(index, ids, cornerUV, uv = []) {
  for (let k = 1; k < ids.length - 1; k++)
    for (const c of [0, k, k + 1]) {
      index.push(ids[c]);
      cornerUV.push(...uv[c] ?? [NaN, NaN]);
    }
}

// ---------- Stream helpers ----------
class ByteQueue {
  buf = new Uint8Array(0);
  constructor(stream) { this.reader = stream.getReader(); }
  async more() {
    const { done, value } = await this.reader.read();
    if (done) return false;
    const next = new Uint8Array(this.buf.length + value.length);
    next.set(this.buf);
    next.set(value, this.buf.length);
    this.buf = next;
    return true;
  }
  async need(n) {
    while (this.buf.length < n) if (!await this.more()) throw new Error('File ends too early');
  }
  // Reads the rest in one go (without repeated copying)
  async rest() {
    const parts = [this.buf];
    for (let r; !(r = await this.reader.read()).done;) parts.push(r.value);
    const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return this.buf = out;
  }
  take(n) { const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out; }
  view() { return new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength); }
}

const TYPES = {};
for (const [names, size, get, max] of [
  ['char int8', 1, 'getInt8', 127], ['uchar uint8', 1, 'getUint8', 255],
  ['short int16', 2, 'getInt16', 32767], ['ushort uint16', 2, 'getUint16', 65535],
  ['int int32', 4, 'getInt32', 2147483647], ['uint uint32', 4, 'getUint32', 4294967295],
  ['float float32', 4, 'getFloat32', 1], ['double float64', 8, 'getFloat64', 1],
]) for (const n of names.split(' ')) TYPES[n] = { size, get, max };

const COMPONENTS = {
  5120: [1, 'getInt8', 127], 5121: [1, 'getUint8', 255], 5122: [2, 'getInt16', 32767],
  5123: [2, 'getUint16', 65535], 5126: [4, 'getFloat32', 1],
};

// Detect by content first, then by extension
function detectFormat(head, name) {
  const text = new TextDecoder('latin1').decode(head);
  const ext = name.split(/[?#]/)[0].split('.').pop().toLowerCase();
  if (text.startsWith('glTF')) return 'glb';
  if (/^ply\r?\n/.test(text)) return 'ply';
  // Binary STL may also start with "solid", but then contains null bytes
  if (/^\s*solid\b/.test(text) && /\b(facet|endsolid)\b/.test(text) && !text.includes('\0')) return 'stl-ascii';
  if (ext === 'stl') return 'stl';
  if (ext === 'obj' || ext === 'gltf') return ext;
  throw new Error('Unknown format: ' + name);
}


/**
 * Throttles a blob as a stream so the build-up is visible even for local files.
 * Meant for demos only.
 */
export function throttledStream(blob, parts = 150, delay = 25) {
  const size = Math.ceil(blob.size / parts);
  let pos = 0;
  return new ReadableStream({
    async pull(c) {
      if (pos >= blob.size) return c.close();
      await new Promise(r => setTimeout(r, delay));
      c.enqueue(new Uint8Array(await blob.slice(pos, pos += size).arrayBuffer()));
    }
  });
}


// ======================================================================
//  Viewer
// ======================================================================

/**
 * Creates canvas, camera, controls and loaders inside a container.
 *
 * Options (all optional):
 *   background  Background color (number 0x181a1f or CSS color '#181a1f'), or null for transparent
 *   pixelRatio  Default: devicePixelRatio
 *   pointSize   Point size of the cloud in pixels (default 2)
 *   throttle    true slows down files from loadFiles/bindFileInput/bindDropZone (demo)
 *   dracoPath   Folder with the Draco decoders (default: jsdelivr)
 *   onStatus(text), onLoad(object), onError(error)
 */
export function createViewer(container, options = {}) {
  // ---------- Scene ----------
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: options.background === null });
  renderer.setPixelRatio(options.pixelRatio ?? devicePixelRatio);
  renderer.domElement.style.cssText = 'display:block;width:100%;height:100%';
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  if (options.background !== null) scene.background = new THREE.Color(options.background ?? 0x181a1f);
  const camera = new THREE.PerspectiveCamera(45, 1, 0.01, 1e6);
  camera.position.set(0, 0, 5);
  const controls = new OrbitControls(camera, renderer.domElement);
  let userMoved = false;
  controls.addEventListener('start', () => userMoved = true);

  const hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 2);
  scene.add(hemi);
  const sun = new THREE.DirectionalLight(0xffffff, 1.5);
  sun.position.set(1, 1, 1);
  camera.add(sun);
  scene.add(camera);
  const environment = new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture;

  function resize() {
    const w = container.clientWidth || 1, h = container.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  const observer = new ResizeObserver(resize);
  observer.observe(container);
  resize();
  renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); });

  const say = text => options.onStatus?.(text);

  // ---------- Model building ----------
  let geometry, points, model, positions, colors, loaded, flushed, capacity, expected;
  const box = new THREE.Box3();
  const tmp = new THREE.Vector3();

  // Per point: texture coordinate and texture number (slot, 0 = none)
  let uvs, slotOf, slots = [], dirtyFrom = Infinity, dirtyTo = 0;
  let companions = new Map(), baseURL = null;
  // Get a companion file (MTL, image) from the file selection or relative to the model URL
  async function companion(path) {
    const local = companions.get(baseName(path));
    if (local) return local;
    if (!baseURL) throw new Error('File missing: ' + path);
    const res = await fetch(new URL(path.trim().replaceAll('\\', '/'), baseURL));
    if (!res.ok) throw new Error('HTTP ' + res.status + ' for ' + path);
    return res.blob();
  }

  // Loads an image in the background, then colors all points that already exist
  function addSlot(blobPromise, { tint = [1, 1, 1], flipV = true } = {}) {
    const slot = { tint, flipV };
    const id = slots.push(slot), owner = slots;
    slot.ready = (async () => {
      const image = await createImageBitmap(await blobPromise);
      if (owner !== slots) return;   // another model has been loaded in the meantime
      const canvas = document.createElement('canvas');
      canvas.width = image.width; canvas.height = image.height;
      canvas.getContext('2d').drawImage(image, 0, 0);
      slot.canvas = canvas;
      const small = document.createElement('canvas');
      small.width = Math.min(image.width, 1024); small.height = Math.min(image.height, 1024);
      const ctx = small.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(image, 0, 0, small.width, small.height);
      slot.pixels = ctx.getImageData(0, 0, small.width, small.height);
      image.close();
      for (let i = 0; i < loaded; i++) if (slotOf[i] === id) paint(i);
      flush();
    })().catch(e => console.warn('Texture not loaded:', e.message));
    return id;
  }

  function paint(i) {
    const slot = slots[slotOf[i] - 1];
    if (!slot?.pixels) return;
    const { width, height, data } = slot.pixels;
    const wrap = t => t - Math.floor(t);
    const u = wrap(uvs[i * 2]), v = wrap(uvs[i * 2 + 1]);
    const x = Math.min(width - 1, u * width | 0);
    const y = Math.min(height - 1, (slot.flipV ? 1 - v : v) * height | 0);
    const o = (y * width + x) * 4;
    for (let k = 0; k < 3; k++) colors[i * 3 + k] = lin(data[o + k] / 255) * slot.tint[k];
    dirtyFrom = Math.min(dirtyFrom, i);
    dirtyTo = Math.max(dirtyTo, i + 1);
  }

  function setUV(i, u, v, slot) {
    if (!slot || !(i >= 0 && i < loaded)) return;
    uvs[i * 2] = u; uvs[i * 2 + 1] = v; slotOf[i] = slot;
    paint(i);
  }

  function disposeTree(root) {
    root?.traverse(o => {
      o.geometry?.dispose();
      for (const m of [o.material].flat()) {
        if (!m) continue;
        for (const v of Object.values(m)) if (v?.isTexture) v.dispose();
        m.dispose();
      }
    });
    if (root) scene.remove(root);
  }

  function reset() {
    disposeTree(points);
    disposeTree(model);
    geometry = points = model = null;
    slots = [];
    dirtyFrom = Infinity; dirtyTo = 0;
    scene.environment = null;
    hemi.visible = sun.visible = true;
    box.makeEmpty();
    userMoved = false;
  }

  function allocate(n) {
    const p = new Float32Array(n * 3), c = new Float32Array(n * 3);
    if (positions && loaded) { p.set(positions.subarray(0, loaded * 3)); c.set(colors.subarray(0, loaded * 3)); }
    const t = new Float32Array(n * 2), id = new Uint16Array(n);
    if (uvs && loaded) { t.set(uvs.subarray(0, loaded * 2)); id.set(slotOf.subarray(0, loaded)); }
    positions = p; colors = c; uvs = t; slotOf = id; capacity = n; flushed = 0;
    geometry.dispose();   // free the old GPU buffers
    geometry.setAttribute('position', new THREE.BufferAttribute(p, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(c, 3));
  }

  // count = 0 if the number is not known in advance (OBJ, ASCII STL)
  function startCloud(count = 0) {
    expected = count;
    loaded = 0;
    positions = colors = uvs = slotOf = null;
    geometry = new THREE.BufferGeometry();
    allocate(Math.min(count || 65536, 1 << 22));   // larger models grow as needed; protects against wrong header counts
    geometry.setDrawRange(0, 0);
    points = new THREE.Points(geometry, new THREE.PointsMaterial({ size: options.pointSize ?? 2, sizeAttenuation: false, vertexColors: true }));
    points.frustumCulled = false;
    scene.add(points);
  }

  // Colors are passed in linear space
  function addVertex(x, y, z, rgb = GREY) {
    if (loaded === capacity) allocate(capacity * 2);
    const i = loaded++ * 3;
    positions[i] = x; positions[i + 1] = y; positions[i + 2] = z;
    colors[i] = rgb[0]; colors[i + 1] = rgb[1]; colors[i + 2] = rgb[2];
    box.expandByPoint(tmp.set(x, y, z));
  }

  function upload(name, from, to) {
    const a = geometry.attributes[name];
    a.addUpdateRange(from * 3, (to - from) * 3);
    a.needsUpdate = true;
  }

  function flush() {
    if (!geometry) return;
    if (dirtyTo > dirtyFrom) { upload('color', dirtyFrom, dirtyTo); dirtyFrom = Infinity; dirtyTo = 0; }
    if (loaded === flushed) return;
    upload('position', flushed, loaded);
    upload('color', flushed, loaded);
    flushed = loaded;
    geometry.setDrawRange(0, loaded);
    fitCamera();
    say(`Points: ${loaded}${expected ? ' / ' + expected : ''}`);
  }

  function fitCamera() {
    if (userMoved || box.isEmpty()) return;
    const center = box.getCenter(new THREE.Vector3());
    const radius = box.getSize(new THREE.Vector3()).length() / 2 || 1;
    camera.position.copy(center).add(new THREE.Vector3(0, 0, radius * 2.8));
    camera.near = radius / 100;
    camera.far = radius * 100;
    camera.updateProjectionMatrix();
    controls.target.copy(center);
  }

  async function showMesh(index, cornerUV, slot) {
    if (slot) await slots[slot - 1].ready;
    flush();
    // A plain point cloud (PLY/OBJ without faces) stays as it is
    if (index && !index.length) { say(`Done: ${loaded} points, no faces`); return; }
    for (const name of ['position', 'color'])
      geometry.setAttribute(name, new THREE.BufferAttribute((name === 'position' ? positions : colors).slice(0, loaded * 3), 3));
    if (index) {
      for (const i of index) if (!(i >= 0 && i < loaded)) throw new Error('Face refers to a missing point');
      geometry.setIndex(new THREE.BufferAttribute(new Uint32Array(index), 1));
    }
    geometry.setDrawRange(0, Infinity);
    geometry.computeVertexNormals();
    geometry.computeBoundingSphere();
    const canvas = slot && slots[slot - 1].canvas;
    let map = null;
    if (canvas && index && cornerUV.some(v => !Number.isNaN(v))) {
      // Split the corners so that a point can have several UVs at texture seams
      const split = geometry.toNonIndexed();   // keeps the smooth normals
      split.setAttribute('uv', new THREE.Float32BufferAttribute(cornerUV.map(v => v || 0), 2));
      split.attributes.color.array.fill(1);
      geometry.dispose();
      geometry = split;
      map = new THREE.CanvasTexture(canvas);
      map.colorSpace = THREE.SRGBColorSpace;
      map.wrapS = map.wrapT = THREE.RepeatWrapping;
    }
    scene.remove(points);
    points.material.dispose();
    points = null;
    model = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial({ map, vertexColors: true, side: THREE.DoubleSide }));
    scene.add(model);
    say('Done: complete model');
  }

  // Calls onLine for each line of text; the display is updated after each chunk
  async function readLines(q, onLine) {
    const dec = new TextDecoder();
    let rest = '', more = true;
    while (more) {
      const lines = (rest + dec.decode(q.take(q.buf.length), { stream: true })).split('\n');
      rest = lines.pop();
      for (const l of lines) onLine(l.trim());
      flush();
      more = await q.more();
    }
    rest += dec.decode();
    if (rest.trim()) onLine(rest.trim());
  }

  // ---------- PLY (ASCII, binary little and big endian) ----------
  async function loadPLY(q) {
    const dec = new TextDecoder('latin1');
    let text, end;
    while (!(end = (text = dec.decode(q.buf)).match(/end_header[ \t]*\r?\n/))) await q.need(q.buf.length + 1);
    q.take(end.index + end[0].length);

    let format;
    const elements = [];
    const type = n => TYPES[n] ?? (() => { throw new Error('Unknown PLY data type: ' + n); })();
    for (const line of text.slice(0, end.index).split(/\r?\n/)) {
      const t = line.trim().split(/\s+/);
      if (t[0] === 'format') format = t[1];
      else if (t[0] === 'element') elements.push({ name: t[1], count: +t[2], props: [] });
      else if (t[0] === 'property') elements.at(-1).props.push(t[1] === 'list'
        ? { name: t[4], list: type(t[2]), type: type(t[3]) }
        : { name: t[2], type: type(t[1]) });
    }

    startCloud(elements.find(e => e.name === 'vertex')?.count);
    const index = [], cornerUV = [];
    // Start loading the texture right away, in parallel
    const props = elements.flatMap(e => e.props.map(p => p.name));
    const uvNames = [['s', 't'], ['u', 'v'], ['texture_u', 'texture_v']].find(n => n.every(p => props.includes(p)));
    const file = text.match(/comment\s+TextureFile\s+(.+)/i)?.[1] ?? [...companions.keys()].find(isImage);
    const slot = file && (uvNames || props.includes('texcoord')) ? addSlot(companion(file)) : 0;
    const emit = (el, row) => {
      if (el.name === 'vertex') {
        let rgb;
        if ('red' in row) rgb = ['red', 'green', 'blue'].map(n => lin(row[n] / el.props.find(p => p.name === n).type.max));
        addVertex(row.x, row.y, row.z, rgb);
        if (uvNames) setUV(loaded - 1, row[uvNames[0]], row[uvNames[1]], slot);
      } else if (el.name === 'face') {
        const ids = row.vertex_indices ?? row.vertex_index;
        if (!ids) return;
        // UVs per face (MeshLab: "texcoord") or per point
        const uv = ids.map((id, k) => row.texcoord ? row.texcoord.slice(k * 2, k * 2 + 2)
          : uvNames ? [uvs[id * 2], uvs[id * 2 + 1]] : undefined);
        if (row.texcoord) ids.forEach((id, k) => setUV(id, ...uv[k], slot));
        addFace(index, ids, cornerUV, uv);
      }
    };

    let e = 0, done = 0;
    const skipEmpty = () => { while (e < elements.length && done >= elements[e].count) { e++; done = 0; } };
    skipEmpty();

    if (format === 'ascii') {
      await readLines(q, line => {
        if (!line || e >= elements.length) return;
        const t = line.split(/\s+/), row = {};
        let i = 0;
        for (const p of elements[e].props)
          row[p.name] = p.list ? Array.from({ length: +t[i++] }, () => +t[i++]) : +t[i++];
        emit(elements[e], row);
        done++;
        skipEmpty();
      });
    } else {
      const le = format === 'binary_little_endian';
      while (e < elements.length) {
        const dv = q.view();
        let used = 0;
        rows: while (e < elements.length) {
          let o = used;
          const row = {};
          const read = type => { const v = dv[type.get](o, le); o += type.size; return v; };
          for (const p of elements[e].props) {
            if (o + (p.list ?? p.type).size > dv.byteLength) break rows;
            if (!p.list) { row[p.name] = read(p.type); continue; }
            const n = read(p.list);
            if (o + n * p.type.size > dv.byteLength) break rows;
            row[p.name] = Array.from({ length: n }, () => read(p.type));
          }
          used = o;
          emit(elements[e], row);
          done++;
          skipEmpty();
        }
        q.take(used);
        flush();
        if (e < elements.length) await q.need(q.buf.length + 1);
      }
    }
    if (e < elements.length) throw new Error('File ends too early');
    await showMesh(index, cornerUV, slot);
  }

  // ---------- STL binary ----------
  async function loadSTL(q) {
    await q.need(84);
    const head = q.take(84).slice();
    const count = new DataView(head.buffer).getUint32(80, true);

    // Materialise variant: "COLOR=RGBA" in the header. Otherwise VisCAM/SolidView.
    const at = new TextDecoder('latin1').decode(head.subarray(0, 80)).indexOf('COLOR=');
    const magics = at >= 0 && at <= 70;
    const base = magics ? [...head.subarray(at + 6, at + 9)].map(v => lin(v / 255)) : GREY;
    const c5 = v => lin((v & 31) / 31);

    startCloud(count * 3);
    let done = 0;
    while (done < count) {
      await q.need(50);
      const n = Math.min(Math.floor(q.buf.length / 50), count - done);
      const dv = q.view();
      for (let i = 0; i < n; i++) {
        const o = i * 50, a = dv.getUint16(o + 48, true);
        let rgb = base;
        if (magics && !(a & 0x8000)) rgb = [c5(a), c5(a >> 5), c5(a >> 10)];
        if (!magics && (a & 0x8000)) rgb = [c5(a >> 10), c5(a >> 5), c5(a)];
        for (let v = 0; v < 3; v++) {
          const p = o + 12 + v * 12;
          addVertex(dv.getFloat32(p, true), dv.getFloat32(p + 4, true), dv.getFloat32(p + 8, true), rgb);
        }
      }
      done += n;
      q.take(n * 50);
      flush();
    }
    await showMesh(null);
  }

  // ---------- STL ASCII (has no colors) ----------
  async function loadSTLAscii(q) {
    startCloud();
    await readLines(q, line => {
      if (!/^vertex\s/i.test(line)) return;
      const t = line.split(/\s+/);
      addVertex(+t[1], +t[2], +t[3]);
    });
    if (!loaded || loaded % 3) throw new Error('ASCII STL incomplete');
    await showMesh(null);
  }

  // ---------- OBJ (colors as "v x y z r g b", an extension of the format) ----------
  async function loadOBJ(q) {
    startCloud();
    const index = [], cornerUV = [], vt = [];
    let slot = 0, wanted = null;
    // OBJ -> MTL -> map_Kd; without an MTL, an image selected alongside is used
    const useTexture = file => { slot ||= addSlot(file); };
    const image = [...companions.keys()].find(isImage);
    await readLines(q, line => {
      const t = line.split(/\s+/);
      if (t[0] === 'v') {
        addVertex(+t[1], +t[2], +t[3], t.length >= 7 ? t.slice(4, 7).map(c => lin(+c)) : undefined);
      } else if (t[0] === 'vt') {
        vt.push([+t[1], +t[2]]);
      } else if (t[0] === 'mtllib' && !wanted) {
        wanted = companion(line.slice(7)).then(b => b.text()).then(mtl => {
          const map = mtl.match(/^\s*map_Kd\s+(.+)$/m)?.[1].trim();
          // Options like "-s 1 1 1" come before the file name
          return companion(map.startsWith('-') ? map.split(/\s+/).pop() : map);
        });
        wanted.catch(() => {});
        useTexture(image ? companions.get(image) : wanted);
      } else if (t[0] === 'f') {
        if (image) useTexture(companions.get(image));
        // "f v/vt/vn": negative values count from the end
        const corners = t.slice(1).map(c => c.split('/'));
        const at = (i, length) => i < 0 ? length + i : i - 1;
        const ids = corners.map(c => at(parseInt(c[0], 10), loaded));
        const uv = corners.map(c => c[1] ? vt[at(parseInt(c[1], 10), vt.length)] : undefined);
        // Only the face tells which UV belongs to which point
        ids.forEach((id, k) => uv[k] && setUV(id, ...uv[k], slot));
        addFace(index, ids, cornerUV, uv);
      }
    });
    await showMesh(index, cornerUV, slot);
  }

  // ---------- GLB and glTF ----------
  const gltfLoader = new GLTFLoader()
    .setDRACOLoader(new DRACOLoader().setDecoderPath(options.dracoPath ?? DRACO_PATH))
    .setMeshoptDecoder(MeshoptDecoder);

  async function showGLTF(data, path = '') {
    const gltf = await gltfLoader.parseAsync(data, path);
    disposeTree(points);
    points = null;
    model = gltf.scene;
    scene.environment = environment;   // otherwise metallic materials look black
    hemi.visible = sun.visible = false;   // otherwise overexposed
    scene.add(model);
    box.setFromObject(model);
    fitCamera();
    say('Done: complete model');
  }

  // Reads one element of an accessor; null while the bytes are still missing
  function accessorReader(json, id, binStart) {
    const a = json.accessors?.[id], view = json.bufferViews?.[a?.bufferView];
    if (!view || a.sparse || view.buffer !== 0 || view.extensions || !COMPONENTS[a.componentType]) return null;
    const [size, get, max] = COMPONENTS[a.componentType];
    const n = { VEC2: 2, VEC4: 4 }[a.type] ?? 3;
    const stride = view.byteStride || size * n;
    const start = binStart + (view.byteOffset || 0) + (a.byteOffset || 0);
    return {
      count: a.count, start,
      read(i, dv, available) {
        const o = start + i * stride;
        const used = Math.min(n, 3);
        if (o + size * used > available) return null;
        return Array.from({ length: used }, (_, k) => {
          const v = dv[get](o + k * size, true);
          return a.normalized ? v / max : v;
        });
      }
    };
  }

  // Collects all point lists of the scene, including their transforms
  function previewParts(json, binStart) {
    const parts = [];
    const visit = (id, parent) => {
      const node = json.nodes[id], local = new THREE.Matrix4();
      if (node.matrix) local.fromArray(node.matrix);
      else local.compose(new THREE.Vector3(...node.translation ?? [0, 0, 0]),
        new THREE.Quaternion(...node.rotation ?? [0, 0, 0, 1]), new THREE.Vector3(...node.scale ?? [1, 1, 1]));
      const matrix = parent.clone().multiply(local);
      for (const prim of json.meshes?.[node.mesh]?.primitives ?? []) {
        if (prim.extensions?.KHR_draco_mesh_compression) continue;
        const pos = accessorReader(json, prim.attributes.POSITION, binStart);
        if (!pos) continue;
        const col = accessorReader(json, prim.attributes.COLOR_0, binStart);
        const factor = json.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorFactor;
        // Embedded base color image (TEXCOORD_0 only)
        const info = json.materials?.[prim.material]?.pbrMetallicRoughness?.baseColorTexture;
        const img = info && !info.texCoord ? json.images?.[json.textures?.[info.index]?.source] : undefined;
        const view = json.bufferViews?.[img?.bufferView];
        const uv = view ? accessorReader(json, prim.attributes.TEXCOORD_0, binStart) : null;
        const image = uv && { id: img.bufferView, type: img.mimeType, start: binStart + (view.byteOffset || 0), length: view.byteLength };
        parts.push({ matrix, pos, col, uv, image, tint: factor?.slice(0, 3), base: factor?.slice(0, 3) ?? GREY, done: 0, colored: 0, mapped: 0 });
      }
      for (const child of node.children ?? []) visit(child, matrix);
    };
    const roots = json.scenes?.[json.scene ?? 0]?.nodes ?? [];
    for (const id of roots) visit(id, new THREE.Matrix4());
    return parts.sort((a, b) => a.pos.start - b.pos.start);
  }

  async function loadGLB(q) {
    await q.need(20);
    const total = q.view().getUint32(8, true), jsonLength = q.view().getUint32(12, true);
    const file = new Uint8Array(total);
    const dv = new DataView(file.buffer);
    let have = 0;
    const pull = () => { const c = q.take(Math.min(q.buf.length, total - have)); file.set(c, have); have += c.length; };
    pull();
    const binStart = 20 + jsonLength + 8;
    let parts, pending = [];

    while (true) {
      if (!parts && have >= 20 + jsonLength) {
        const json = JSON.parse(new TextDecoder().decode(file.subarray(20, 20 + jsonLength)));
        parts = previewParts(json, binStart);
        startCloud(parts.reduce((s, p) => s + p.pos.count, 0));
        let offset = 0;
        for (const p of parts) { p.offset = offset; offset += p.pos.count; }
        const images = new Map();
        for (const p of parts) {
          if (!p.image) continue;
          const key = p.image.id + ':' + p.tint;
          if (!images.has(key)) {
            let arrived;
            const blob = new Promise(r => arrived = r);
            images.set(key, { ...p.image, arrived, slot: addSlot(blob, { tint: p.tint, flipV: false }) });
          }
          p.tex = images.get(key);
        }
        pending = [...images.values()];
      }
      if (parts) {
        // Append points in file order
        for (const p of parts) {
          while (p.done < p.pos.count) {
            const v = p.pos.read(p.done, dv, have);
            if (!v) break;
            tmp.set(...v).applyMatrix4(p.matrix);
            addVertex(tmp.x, tmp.y, tmp.z, p.base);
            p.done++;
          }
          if (p.done < p.pos.count) break;
        }
        // Hand over images as soon as their bytes are complete
        pending = pending.filter(t => {
          if (have < t.start + t.length) return true;
          t.arrived(new Blob([file.slice(t.start, t.start + t.length)], { type: t.type }));
          return false;
        });
        for (const p of parts) {
          if (!p.tex) continue;
          while (p.mapped < p.done) {
            const t = p.uv.read(p.mapped, dv, have);
            if (!t) break;
            setUV(p.offset + p.mapped++, t[0], t[1], p.tex.slot);
          }
        }
        flush();
        // Colors often come later in a GLB and are filled in afterwards
        for (const p of parts) {
          if (!p.col || p.tex) continue;
          const from = p.colored;
          while (p.colored < p.done) {
            const c = p.col.read(p.colored, dv, have);
            if (!c) break;
            colors.set(c.map((v, k) => v * (p.base === GREY ? 1 : p.base[k])), (p.offset + p.colored) * 3);
            p.colored++;
          }
          if (p.colored > from) upload('color', p.offset + from, p.offset + p.colored);
        }
      }
      if (have >= total) break;
      await q.need(1);
      pull();
    }
    await Promise.all(slots.map(t => t.ready));
    flush();
    say('Building model …');
    await showGLTF(file.buffer);   // three.js takes care of materials, textures and normals
  }

  // .gltf is JSON: loaded completely and shown without a point cloud phase
  async function loadGLTF(q) {
    say('Loading glTF …');
    // For URLs, external .bin files and images are fetched relative to the file
    await showGLTF(new TextDecoder().decode(await q.rest()), baseURL ? baseURL.href.replace(/[^/]*$/, '') : '');
  }

  // ---------- Wrapper: picks the matching loader ----------
  const LOADERS = { ply: loadPLY, stl: loadSTL, 'stl-ascii': loadSTLAscii, obj: loadOBJ, glb: loadGLB, gltf: loadGLTF };

  // ---------- Loading ----------
  let busy = false;

  async function load(source, { name, extra = [] } = {}) {
    if (busy) throw new Error('A model is already loading');
    name ??= source.name ?? String(source);
    busy = true;
    let q;
    try {
      reset();
      companions = new Map([...extra].map(f => [f.name.toLowerCase(), f]));
      baseURL = typeof source === 'string' ? new URL(source, location.href) : null;
      let stream = source;
      if (typeof source === 'string') {
        const res = await fetch(source);
        if (!res.ok) throw new Error('HTTP ' + res.status);
        stream = res.body;
      } else if (source instanceof Blob) {
        stream = source.stream();
      }
      q = new ByteQueue(stream);
      while (q.buf.length < 512 && await q.more());
      await LOADERS[detectFormat(q.buf.subarray(0, 512), name)](q);
      options.onLoad?.(model ?? points);
    } catch (e) {
      say('Error: ' + e.message);
      options.onError?.(e);
      throw e;
    } finally {
      q?.reader.cancel().catch(() => {});
      busy = false;
    }
  }

  // Picks the model from a file list and takes the rest as companion files (MTL, images)
  function loadFiles(fileList, { throttle = options.throttle } = {}) {
    const files = [...fileList];
    const model = files.find(f => MODEL_EXT.test(f.name));
    if (!model) { say('Please also select the model file'); return Promise.resolve(); }
    return load(throttle ? throttledStream(model) : model, { name: model.name, extra: files.filter(f => f !== model) })
      .catch(() => {});   // errors are reported through onStatus/onError
  }

  function bindFileInput(input) {
    const handler = () => { loadFiles(input.files); input.value = ''; };
    input.addEventListener('change', handler);
    return () => input.removeEventListener('change', handler);
  }

  function bindDropZone(element = container) {
    const over = e => e.preventDefault();
    const drop = e => { e.preventDefault(); loadFiles(e.dataTransfer.files); };
    element.addEventListener('dragover', over);
    element.addEventListener('drop', drop);
    return () => { element.removeEventListener('dragover', over); element.removeEventListener('drop', drop); };
  }

  function clear() { if (!busy) { reset(); say(''); } }

  function dispose() {
    renderer.setAnimationLoop(null);
    observer.disconnect();
    reset();
    controls.dispose();
    environment.dispose();
    renderer.dispose();
    renderer.domElement.remove();
  }

  return { load, loadFiles, bindFileInput, bindDropZone, clear, resize, dispose,
    get busy() { return busy; }, three: { THREE, renderer, scene, camera, controls } };

}
