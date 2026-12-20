// The dashboard's map drawn with three.js: the same picture as mapgl.js
// (the dot board, lit pulses, arcs, dots), with the same shaders and the
// same instance data, rendered through three's WebGLRenderer instead of
// raw WebGL calls. app.js picks it as window.createMapThree; set
// localStorage.mapGL to 'raw' for mapgl.js, or 'off' for the 2D map.
import {
  WebGLRenderer, Scene, OrthographicCamera, Mesh, BufferGeometry, InstancedBufferGeometry, BufferAttribute,
  InstancedInterleavedBuffer, InterleavedBufferAttribute, RawShaderMaterial, DataTexture, RedFormat, UnsignedByteType,
  NearestFilter, GLSL3, CustomBlending, NoBlending, OneFactor, OneMinusSrcAlphaFactor, DoubleSide,
} from './vendor/three.min.js';

const strip = (src) => src.replace(/^#version 300 es\n/, ''); // three adds it (glslVersion)
const QUAD_INDEX = [0, 1, 2, 2, 1, 3]; // the strip order of MAPGL_QUAD as two triangles

function createMapThree(canvas, mask) {
  const mode = localStorage.getItem('mapGL');
  if (mode === 'off' || mode === 'raw') return null;
  let renderer;
  try {
    renderer = new WebGLRenderer({ canvas, alpha: false, antialias: false, depth: false, stencil: false,
      premultipliedAlpha: true, failIfMajorPerformanceCaveat: mode !== 'force' });
  } catch {
    return null; // no WebGL 2, or only a software one
  }
  renderer.autoClear = true;
  renderer.sortObjects = true;

  const css = getComputedStyle(canvas);
  const cssColor = (name, fb) => mapglColor(css.getPropertyValue(name).trim(), fb);
  const SEA = cssColor('--sea', [0.09, 0.09, 0.11, 1]), LAND = cssColor('--land', [0.23, 0.25, 0.28, 1]);
  const PLATE = cssColor('--plate', [0.05, 0.05, 0.06, 1]), PULSE = cssColor('--pulse', [0.84, 0.9, 0.99, 1]);
  renderer.setClearColor(0, 1);

  // Uniforms shared by every layer; arrays work as vecN values in three.
  const u = {
    uView: { value: [0, 0, 1] }, uSize: { value: [1, 1] }, uDpr: { value: 1 },
    uPitch: { value: 7 }, uRadius: { value: 7 * 0.36 }, uGrid: { value: [0, 0] },
    uWorld: { value: [mask.w, mask.h] }, uSea: { value: SEA }, uLand: { value: LAND }, uPlate: { value: PLATE },
    uWidth: { value: 1 }, uColor: { value: [0.36, 0.62, 0.96, 1] },
  };
  const tex = new DataTexture(mapglMaskBytes(mask), mask.MW, mask.MH, RedFormat, UnsignedByteType);
  tex.minFilter = tex.magFilter = NearestFilter;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  u.uMask = { value: tex };

  const premultiplied = { blending: CustomBlending, blendSrc: OneFactor, blendDst: OneMinusSrcAlphaFactor,
    blendSrcAlpha: OneFactor, blendDstAlpha: OneMinusSrcAlphaFactor, transparent: true };
  const material = (vs, fs, extra) => new RawShaderMaterial({
    glslVersion: GLSL3, vertexShader: strip(vs), fragmentShader: strip(fs), uniforms: u,
    // The shaders flip y (css px run downwards), which turns the quads
    // round; three would cull them as back faces.
    side: DoubleSide, depthTest: false, depthWrite: false, ...extra,
  });
  const scene = new Scene();
  const camera = new OrthographicCamera(); // the shaders place everything in clip space themselves
  const layer = (geometry, mat, order) => {
    const m = new Mesh(geometry, mat);
    m.frustumCulled = false;
    m.renderOrder = order;
    scene.add(m);
    return m;
  };

  // 1. The board: one quad over the canvas.
  const boardGeo = new BufferGeometry();
  boardGeo.setAttribute('aPos', new BufferAttribute(MAPGL_QUAD, 2));
  boardGeo.setIndex(QUAD_INDEX);
  layer(boardGeo, material(MAPGL_VS_BOARD, MAPGL_FS_BOARD, { blending: NoBlending }), 0);

  // Disc and arc layers: a quad drawn once per instance, the instance data
  // interleaved exactly as mapgl.js lays it out.
  const discMat = material(MAPGL_VS_DISC, MAPGL_FS_DISC, premultiplied);
  const discLayer = (order) => {
    const geo = new InstancedBufferGeometry();
    geo.setAttribute('aCorner', new BufferAttribute(MAPGL_QUAD, 2));
    geo.setIndex(QUAD_INDEX);
    geo.instanceCount = 0;
    const L = { geo, data: new Float32Array(0), buf: null, mesh: layer(geo, discMat, order) };
    L.mesh.visible = false;
    return L;
  };
  // Points a layer at new instance data; a new buffer only when it grew.
  const fill = (L, data, n, stride, attrs) => {
    if (!L.buf || L.buf.array !== data) {
      L.buf = new InstancedInterleavedBuffer(data, stride);
      for (const [name, size, off] of attrs) L.geo.setAttribute(name, new InterleavedBufferAttribute(L.buf, size, off));
    }
    L.buf.needsUpdate = true;
    L.geo.instanceCount = n;
    L.mesh.visible = n > 0;
  };
  const DISC_ATTRS = [['aGeom', 4, 0], ['aFill', 4, 4], ['aRim', 4, 8], ['aScreen', 1, 12]];
  const lit = discLayer(1);
  const arcGeo = new InstancedBufferGeometry();
  arcGeo.setAttribute('aCorner', new BufferAttribute(MAPGL_RIBBON, 2));
  arcGeo.setIndex(QUAD_INDEX);
  arcGeo.instanceCount = 0;
  const arcs = { geo: arcGeo, buf: null, mesh: layer(arcGeo, material(MAPGL_VS_ARC, MAPGL_FS_ARC, premultiplied), 2) };
  arcs.mesh.visible = false;
  const marks = discLayer(3);

  let view = { ox: 0, oy: 0, k: 1 }, cw = 0, ch = 0, dpr = 1, pitch = 7;
  let pulses = [], raf = 0, visible = true, lost = false, dead = false;
  const litCells = new Map();

  function draw(now) {
    raf = 0;
    if (dead || lost || !cw || !ch) return;
    const { gx, gy } = mapglGrid(cw, ch, pitch);
    u.uView.value = [view.ox, view.oy, view.k];
    u.uSize.value = [cw, ch];
    u.uDpr.value = dpr;
    u.uPitch.value = pitch; u.uRadius.value = pitch * 0.36;
    u.uGrid.value = [gx, gy];
    const n = mapglLit(pulses, view, pitch, cw, ch, now, PULSE, litCells, lit);
    fill(lit, lit.data, n, MAPGL_DISC, DISC_ATTRS);
    renderer.render(scene, camera);
    if (pulses.length && visible) raf = requestAnimationFrame(draw);
  }
  const redraw = () => { if (!raf && !dead) raf = requestAnimationFrame(draw); };

  const io = new IntersectionObserver((es) => {
    visible = es[es.length - 1].isIntersecting;
    if (visible) redraw();
  });
  io.observe(canvas);
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    lost = true;
    if (!dead && api.onLost) api.onLost();
  });

  const api = {
    renderer: 'three',
    setView(ox, oy, k, w, h) {
      view = { ox, oy, k };
      const d = window.devicePixelRatio || 1;
      if (w !== cw || h !== ch || d !== dpr) {
        cw = w; ch = h; dpr = d;
        renderer.setPixelRatio(dpr);
        renderer.setSize(w, h, true);
      }
      redraw();
    },
    setPitch(p) { pitch = p; redraw(); },
    setArcs(list, color, width) {
      const { data, n } = mapglArcData(list);
      fill(arcs, data, n, MAPGL_ARC, [['aSeg', 4, 0], ['aAlpha', 1, 4]]);
      if (color) u.uColor.value = color;
      if (width) u.uWidth.value = width;
      redraw();
    },
    setMarks(list) {
      const data = mapglMarkData(list);
      marks.data = data;
      fill(marks, data, list.length, MAPGL_DISC, DISC_ATTRS);
      redraw();
    },
    setPulses(list) { pulses = list; redraw(); },
    destroy() {
      dead = true;
      if (raf) cancelAnimationFrame(raf);
      io.disconnect();
      scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
      discMat.dispose();
      tex.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
    },
    onLost: null,
  };
  return api;
}

window.createMapThree = createMapThree;
