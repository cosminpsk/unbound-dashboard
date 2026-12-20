// What the dashboard uses from three.js, bundled and minified into
// web/static/vendor/three.min.js by `make three` (esbuild drops the rest).
// Add a name here when globe.js or mapthree.js starts importing it.
export {
  WebGLRenderer, Scene, PerspectiveCamera, OrthographicCamera, Group, Mesh, Points, LineSegments,
  SphereGeometry, BufferGeometry, BufferAttribute, Float32BufferAttribute,
  InstancedBufferGeometry, InstancedInterleavedBuffer, InterleavedBufferAttribute,
  ShaderMaterial, RawShaderMaterial, MeshBasicMaterial, DataTexture,
  Color, Vector3,
  RedFormat, UnsignedByteType, NearestFilter, GLSL3,
  AdditiveBlending, CustomBlending, NoBlending, OneFactor, OneMinusSrcAlphaFactor, BackSide, DoubleSide,
} from 'three';
export { OrbitControls } from 'three/addons/controls/OrbitControls.js';
