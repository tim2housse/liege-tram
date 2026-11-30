/**
 * The one material of the ground surface ("uber" MeshStandardMaterial). Every vertex carries its surface class
 * (`surf.x`, see CLS in format.ts), flags, distance to the nearest kerb line and the owning road's half width, plus
 * pattern coordinates `pat` in metres (road frame: along / across). The fragment shader picks a layer of the
 * generated texture arrays, adds the class-specific details (paint wear, manholes, gullies, kerbstone joints,
 * patched asphalt, wheel paths, cracks) and fades to the orthophoto with distance. Wetness / puddles / snow are
 * applied afterwards by `sky.applyWetness` (it hooks `normal_fragment_maps`, which this material leaves intact).
 */
import { MeshStandardMaterial, Vector4, type Texture, type DataArrayTexture, type WebGLProgramParametersWithUniforms } from 'three';
import { TILE } from './textures.ts';

export interface SurfaceMaterialOptions {
  albedo: DataArrayTexture;
  detail: DataArrayTexture;
  ortho: Texture | null;
  /** Ortho rectangle: minX, minZ, width, height (world metres). */
  orthoRect: [number, number, number, number];
  quest: boolean;
}

const VERT_PARS = /* glsl */ `
attribute vec2 pat;
attribute vec4 surf;
varying vec2 vPat;
flat varying vec4 vSurf;
varying vec3 vGW;
`;
const VERT_MAIN = /* glsl */ `
vPat = pat;
vSurf = surf;
{
  vec4 gw = modelMatrix * vec4(transformed, 1.0);
  vGW = gw.xyz;
}
`;

const FRAG_PARS = /* glsl */ `
precision highp sampler2DArray;
uniform sampler2DArray gAlb;
uniform sampler2DArray gDet;
uniform sampler2D gOrtho;
uniform vec4 gOrthoRect;
uniform float gTile[8];
uniform float gDebug;
varying vec2 vPat;
flat varying vec4 vSurf;
varying vec3 vGW;
float gh(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
vec4 gA(vec2 uv, float layer) { return texture(gAlb, vec3(uv / gTile[int(layer)], layer)); }
vec4 gD(vec2 uv, float layer) { return texture(gDet, vec3(uv / gTile[int(layer)], layer)); }
struct GS { vec3 alb; float rough; vec2 nrm; float ao; float metal; };
vec3 gOrthoAt(vec2 xz) {
  vec2 ouv = (xz - gOrthoRect.xy) / gOrthoRect.zw;
  return texture2D(gOrtho, vec2(ouv.x, 1.0 - ouv.y)).rgb;
}
float gInOrtho(vec2 xz) {
  vec2 ouv = (xz - gOrthoRect.xy) / gOrthoRect.zw;
  vec2 e = min(ouv, 1.0 - ouv);
  return smoothstep(0.0, 0.01, min(e.x, e.y));
}
float gLineGrid(float x, float period, float width) {
  float d = abs(fract(x / period + 0.5) - 0.5) * period;
  float fw = fwidth(x) * 0.75 + 1e-4;
  float line = 1.0 - smoothstep(width - fw, width + fw, d);
  return mix(line, width * 2.0 / period, smoothstep(0.3, 0.9, fw / period * 2.0));
}
// layer, colour multiplier, roughness multiplier, normal strength, ortho weight near / far
void gClass(int c, float variant, out float layer, out vec3 tint, out float rmul, out float nstr, out vec2 ow) {
  layer = 0.0; tint = vec3(1.0); rmul = 1.0; nstr = 1.0; ow = vec2(0.0, 0.85);
  if (c == 0) { layer = 5.0; tint = vec3(0.75); ow = vec2(0.85, 1.0); }               // bg
  else if (c == 1) { layer = 0.0; tint = vec3(0.9 + 0.35 * variant); }                 // asphalt
  else if (c == 2) { layer = 1.0; tint = vec3(0.95, 0.95, 0.97); ow.y = 0.7; }         // road setts
  else if (c == 3) { layer = 2.0; tint = vec3(0.85); }                                  // road pavers
  else if (c == 4) { layer = 6.0; tint = vec3(0.9); }                                   // road concrete
  else if (c == 5) { layer = 1.0; tint = vec3(1.05, 1.03, 1.0); }                       // gutter
  else if (c == 6) { layer = 6.0; tint = vec3(1.45, 1.43, 1.38); rmul = 0.9; }          // kerb top
  else if (c == 7) {                                                                    // pavement
    float k = floor(variant * 4.0);
    if (k < 2.0) { layer = 2.0; tint = vec3(1.08, 1.06, 1.03); }
    else if (k < 3.0) { layer = 3.0; tint = vec3(0.9, 0.9, 0.88); }
    else { layer = 2.0; tint = vec3(1.12, 0.96, 0.86); }
  }
  else if (c == 8) { layer = 0.0; tint = vec3(1.25); }                                  // foot asphalt
  else if (c == 9) { layer = 5.0; tint = vec3(1.0); ow.x = 0.15; }                      // gravel
  else if (c == 10) { layer = 5.0; tint = vec3(0.62, 0.5, 0.38); ow.x = 0.3; }          // dirt
  else if (c == 11) { layer = 2.0; tint = vec3(1.0, 0.97, 0.93); }                      // pavers (esplanade #8d8982)
  else if (c == 12) { layer = 1.0; tint = vec3(1.05); }                                 // setts
  else if (c == 13) { layer = 3.0; tint = vec3(1.0); }                                  // slabs
  else if (c == 14) { layer = 0.0; tint = vec3(2.3, 1.05, 0.85); }                      // cycle red
  else if (c == 15) { layer = 4.0; tint = vec3(1.0); ow = vec2(0.0, 0.8); }           // lawn
  else if (c == 16) { layer = 4.0; tint = vec3(0.55, 0.5, 0.42); ow = vec2(0.6, 1.0); } // forest floor
  else if (c == 17) { layer = 4.0; tint = vec3(1.08, 1.08, 1.0); ow = vec2(0.0, 0.5); }  // reservation grass
  else if (c == 18) { layer = 6.0; tint = vec3(0.95); }                                 // reservation concrete
  else if (c == 19) { layer = 1.0; tint = vec3(1.0); }                                  // reservation setts
  else if (c == 20) { layer = 0.0; tint = vec3(1.2); }                                  // parking
  else if (c == 21) { layer = 0.0; tint = vec3(1.0); ow.y = 0.5; }                      // paint (handled below)
  else if (c == 22) { layer = 6.0; tint = vec3(0.6); }                                  // track base
  else if (c == 23) { layer = 6.0; tint = vec3(1.35, 1.33, 1.3); ow = vec2(0.0); }       // kerb face
  else if (c == 24) { layer = 3.0; tint = vec3(0.92, 0.9, 0.86); ow = vec2(0.0); nstr = 2.0; } // walls
  else if (c == 25) { layer = 3.0; tint = vec3(0.95); }                                 // steps
  else if (c == 26) { layer = 4.0; tint = vec3(1.0, 1.15, 0.9); ow = vec2(0.1, 0.8); } // pitch
  else if (c == 27) { layer = 6.0; tint = vec3(0.04); ow = vec2(0.0); }                 // dark
  else if (c == 28) { layer = 5.0; tint = vec3(0.55, 0.53, 0.52); ow = vec2(0.4, 1.0); }// ballast
  else if (c == 29) { layer = 6.0; tint = vec3(1.0); ow = vec2(0.0); nstr = 0.3; }      // bridge concrete
}
bool gIsRoad(int c) { return c == 1 || c == 2 || c == 3 || c == 4 || c == 20; }
bool gIsAsphalt(int c) { return c == 1 || c == 8 || c == 14 || c == 20 || c == 21; }
`;

const FRAG_COLOR = /* glsl */ `
GS gs;
float gDist = length(vViewPosition);
{
  int cls = int(vSurf.x + 0.5);
  float variant = gh(vec2(vSurf.y, 0.37 + vSurf.x));
  float kd = vSurf.z * 0.02;
  float hw = vSurf.w * 0.1;
  float layer; vec3 tint; float rmul; float nstr; vec2 ow;
  gClass(cls, variant, layer, tint, rmul, nstr, ow);
  vec2 uv = vPat;
  // anti-tiling: macro noise (64 m) in world space
  vec4 mac = texture(gAlb, vec3(vGW.xz / gTile[7], 7.0));
  if (cls == 23 || cls == 24 || cls == 27 || cls == 29) mac = vec4(0.5, 0.5, 0.0, 0.5);
  vec4 a = gA(uv, layer);
  vec4 d = gD(uv, layer);
  vec3 alb = a.rgb * tint;
  float rough = d.b * rmul;
  vec2 nrm = (d.rg - 0.5) * 2.0 * nstr;
  float ao = d.a;
  float metal = 0.0;
  float near = 1.0 - smoothstep(25.0, 70.0, gDist);
  float detailFade = 1.0 - smoothstep(70.0, 400.0, gDist);
  // large-scale tone variation (sun-bleached, dirt)
  alb *= 0.86 + 0.28 * mac.r;
  if (layer == 4.0) {
    // lawns: second scale + colour drift to break tiling
    vec4 a2 = gA(uv * 0.37 + 0.13, 4.0);
    alb = mix(alb, a2.rgb * tint, 0.45) * mix(vec3(1.12, 1.0, 0.75), vec3(0.85, 1.05, 1.0), mac.g);
  }
  if (layer == 0.0) {
    vec4 a2 = gA(uv * 0.31 + 0.71, 0.0);
    alb = mix(alb, a2.rgb * tint, 0.4);
  }
  // ── asphalt wear: patches, sealed cracks, wheel paths, oil
  if (gIsAsphalt(cls) && cls != 21) {
    if (cls == 1 || cls == 20) {
      float seg = floor(uv.x / 23.0);
      float hp = gh(vec2(seg, variant * 13.0));
      if (hp > 0.45 && hw > 0.0) {
        float u0 = (seg + 0.1 + 0.35 * gh(vec2(seg, 2.0))) * 23.0;
        float u1 = u0 + 2.0 + 9.0 * gh(vec2(seg, 3.0));
        float v0 = (gh(vec2(seg, 4.0)) - 0.6) * hw * 1.6;
        float v1 = v0 + 1.2 + hw * gh(vec2(seg, 5.0));
        vec2 dd = min(uv - vec2(u0, v0), vec2(u1, v1) - uv);
        float inP = step(0.0, min(dd.x, dd.y));
        float edge = inP * (1.0 - smoothstep(0.03, 0.06, min(dd.x, dd.y)));
        vec4 ap = gA(uv * 1.3 + 0.5, 0.0);
        float newer = gh(vec2(seg, 6.0));
        alb = mix(alb, ap.rgb * (newer > 0.5 ? 0.7 : 1.15), inP * 0.85);
        alb = mix(alb, vec3(0.035), edge * 0.9);
        rough = mix(rough, 0.45, edge);
      }
    }
    // crack network, tar-sealed
    float cr = mac.b;
    float crack = smoothstep(0.55, 0.95, cr) * near * step(0.35, mac.a);
    alb = mix(alb, vec3(0.03), crack * 0.8);
    rough = mix(rough, 0.5, crack);
    if (hw > 1.5 && (cls == 1)) {
      // wheel paths: lanes of ~3.2 m, wheels at ±0.85 m from the lane centre
      float lanes = max(1.0, floor(2.0 * hw / 3.0 + 0.3));
      float lw = 2.0 * hw / lanes;
      float vl = mod(uv.y + hw, lw) - 0.5 * lw;
      float wp = 1.0 - smoothstep(0.1, 0.45, abs(abs(vl) - 0.85));
      float oil = 1.0 - smoothstep(0.08, 0.35, abs(vl));
      alb *= 1.0 - 0.06 * wp * detailFade;
      rough = mix(rough, rough * 0.94, wp * detailFade);
      alb *= 1.0 - 0.1 * oil * smoothstep(0.4, 0.8, mac.a) * detailFade;
      // manholes (cast iron, 62 cm)
      float mseg = floor(uv.x / 41.0);
      float mh = gh(vec2(mseg, variant * 7.0 + 1.0));
      float mu = (mseg + 0.3 + 0.4 * mh) * 41.0;
      float laneK = floor(gh(vec2(mseg, 9.0)) * lanes);
      float mv = -hw + (laneK + 0.5) * lw;
      vec2 md = uv - vec2(mu, mv);
      float r = length(md);
      if (r < 0.36 && mh > 0.2) {
        float disc = 1.0 - smoothstep(0.30, 0.31, r);
        float rim = smoothstep(0.30, 0.31, r) * (1.0 - smoothstep(0.35, 0.36, r));
        float grooves = step(0.5, fract(md.x * 9.0 + 0.25)) * step(0.5, fract(md.y * 9.0)) + step(0.5, fract(md.x * 9.0 + 0.75)) * step(0.5, fract(md.y * 9.0 + 0.5));
        grooves = min(1.0, grooves) * step(r, 0.24);
        float rings = step(0.5, fract(r * 22.0)) * step(0.24, r);
        vec3 iron = vec3(0.07, 0.068, 0.065) * (1.0 + 0.6 * (grooves + rings));
        alb = mix(alb, iron, disc);
        alb = mix(alb, vec3(0.16, 0.15, 0.14), rim);
        rough = mix(rough, 0.42 - 0.12 * grooves, disc);
        metal = mix(metal, 0.35, disc);
        nrm = mix(nrm, vec2(0.0), disc + rim);
        nrm += vec2(md.x, md.y) * 1.5 * rim;
      }
    }
  }
  if (cls == 21) {
    // white paint: thermoplastic, worn where wheels pass
    float wear = smoothstep(0.35, 0.75, gA(uv * 2.7, 5.0).r * 1.4 + (mac.a - 0.5) * 0.8 + 0.1);
    vec3 paintC = vec3(0.72, 0.72, 0.70) * (0.9 + 0.2 * mac.r);
    alb = mix(paintC, alb * 1.4, wear * 0.55);
    rough = mix(0.55, rough, wear * 0.5);
    nrm *= 0.3;
  }
  if (cls == 5) {
    // gully grates every 19 m in the gutter
    float gseg = floor(uv.x / 19.0);
    float gu = (gseg + 0.5) * 19.0;
    vec2 gd = vec2(uv.x - gu, kd - 0.17);
    if (abs(gd.x) < 0.27 && abs(gd.y) < 0.15) {
      float slot = step(0.45, fract(gd.y * 28.0 + 0.5)) * step(abs(gd.x), 0.22) * step(abs(gd.y), 0.11);
      vec3 iron = vec3(0.075, 0.07, 0.065);
      alb = mix(iron * 1.3, vec3(0.008), slot);
      rough = 0.5;
      metal = 0.3;
      nrm = vec2(0.0);
      ao = 1.0 - 0.6 * slot;
    }
    // dirt collects along the kerb
    alb *= 0.8 + 0.2 * smoothstep(0.0, 0.3, kd);
  }
  if (cls == 6) {
    // kerbstones: 1 m long, joints, worn front edge
    alb *= 1.0 - 0.5 * (1.0 - smoothstep(0.0, 0.012, abs(fract(uv.x + 0.5) - 0.5)));
    alb *= 0.85 + 0.15 * smoothstep(0.0, 0.04, kd);
    nrm *= 0.5;
  }
  if (cls == 23) {
    float jn = 1.0 - smoothstep(0.0, 0.01, abs(fract(uv.x + 0.5) - 0.5));
    alb *= 1.0 - 0.45 * jn;
  }
  if (cls == 25) {
    // steps: treads 30 cm with darker nosing shadow lines
    float t = fract(uv.x / 0.3);
    alb *= 0.75 + 0.25 * smoothstep(0.0, 0.15, t);
  }
  if (cls == 24) {
    // quay / bridge walls: weathered limestone, darker towards the bottom (water stains)
    alb *= 0.75 + 0.35 * mac.r;
    alb *= mix(0.55, 1.0, smoothstep(-6.0, -2.5, vGW.y));
  }
  if (cls == 29) {
    float joint = gLineGrid(uv.x, 4.0, 0.018);
    float form = gLineGrid(uv.y, 1.5, 0.012);
    alb *= 1.0 - 0.14 * joint - 0.04 * form;
    rough = 0.82;
    nrm *= 0.25;
  }
  if (cls == 7 || cls == 11 || cls == 13 || cls == 12) {
    // utility covers in pavements and squares
    float cseg = floor(uv.x / 27.0);
    float ch = gh(vec2(cseg, variant * 3.0 + 4.0));
    vec2 cd = uv - vec2((cseg + 0.5) * 27.0, (ch - 0.5) * 2.0);
    if (ch > 0.5 && max(abs(cd.x), abs(cd.y)) < 0.32) {
      float frame = step(0.27, max(abs(cd.x), abs(cd.y)));
      alb = mix(alb * 0.9, vec3(0.12, 0.115, 0.11), frame);
      metal = 0.25 * frame;
      rough = mix(rough, 0.45, frame);
    }
  }
  // dark joints / AO
  alb *= mix(1.0, ao, 0.8);
  // ── distance: blend towards the orthophoto (seamless with the far terrain)
  float inO = gInOrtho(vGW.xz);
  vec3 oc = gOrthoAt(vGW.xz) * 1.08;
  float distW = smoothstep(90.0, 900.0, gDist);
  float w = mix(ow.x, ow.y, distW) * inO;
  if (cls == 0) {
    // unmapped urban ground (verges, courtyards, gardens): the orthophoto decides between vegetation and paving,
    // the material detail comes from the grass / concrete layers; far away it is the orthophoto itself
    float olum = dot(oc, vec3(0.3, 0.5, 0.2));
    float green = smoothstep(0.005, 0.03, oc.g - max(oc.r, oc.b));
    vec4 gr = gA(uv, 4.0);
    vec4 cc = gA(uv, 6.0);
    vec3 nearC = mix(cc.rgb * clamp(olum / 0.25, 0.5, 1.6), gr.rgb * mix(vec3(1.0), oc / max(0.02, olum) * 0.6 + 0.4, 0.4), green);
    rough = mix(0.85, 0.95, green);
    alb = mix(oc * (0.75 + 0.5 * dot(a.rgb, vec3(0.333)) / 0.42), nearC, (1.0 - smoothstep(30.0, 140.0, gDist)) * inO);
    if (inO < 0.999) alb = oc;
    w = 0.0;
    if (inO < 0.999) {
      // beyond the orthophoto (horizon ring): woods, fields and villages at kilometre scale
      vec4 m1 = texture(gAlb, vec3(vGW.xz / 3000.0, 7.0));
      vec4 m2 = texture(gAlb, vec3(vGW.xz / 900.0 + 0.3, 7.0));
      vec3 wood = vec3(0.035, 0.05, 0.028), field = vec3(0.09, 0.1, 0.05), crop = vec3(0.16, 0.14, 0.08), town = vec3(0.13, 0.12, 0.11);
      vec3 rural = mix(field, crop, smoothstep(0.45, 0.6, m2.g));
      rural = mix(rural, wood, smoothstep(0.5, 0.62, m1.r));
      rural = mix(rural, town, smoothstep(0.62, 0.72, m1.g) * 0.7);
      alb = mix(rural, alb, inO);
    }
  }
  alb = mix(alb, oc, clamp(w, 0.0, 1.0));
  rough = mix(rough, 0.95, w * 0.7);
  nrm *= detailFade * (1.0 - w);
  if (gDebug > 0.5) { float h = float(cls) * 0.61803; alb = 0.15 + 0.6 * vec3(fract(h), fract(h * 1.7 + 0.3), fract(h * 2.9 + 0.6)); nrm = vec2(0.0); }
  gs.alb = alb; gs.rough = clamp(rough, 0.03, 1.0); gs.nrm = nrm; gs.ao = ao; gs.metal = metal;
}
diffuseColor.rgb = gs.alb;
`;

const FRAG_NORMAL = /* glsl */ `
{
  // tangent frame from screen-space derivatives of the view position and the pattern uv
  vec3 q0 = dFdx(-vViewPosition), q1 = dFdy(-vViewPosition);
  vec2 st0 = dFdx(vPat), st1 = dFdy(vPat);
  vec3 N = normal;
  vec3 q1perp = cross(q1, N), q0perp = cross(N, q0);
  vec3 Tt = q1perp * st0.x + q0perp * st1.x;
  vec3 Bt = q1perp * st0.y + q0perp * st1.y;
  float det = max(dot(Tt, Tt), dot(Bt, Bt));
  float sc = det == 0.0 ? 0.0 : inversesqrt(det);
  vec3 nb = normalize(N + (Tt * sc) * gs.nrm.x + (Bt * sc) * gs.nrm.y);
  normal = nb;
}
`;

export function createSurfaceMaterial(o: SurfaceMaterialOptions): MeshStandardMaterial {
  const m = new MeshStandardMaterial({ roughness: 1, metalness: 0, color: 0xffffff });
  m.name = 'ground-surface';
  const uniforms = {
    gAlb: { value: o.albedo },
    gDet: { value: o.detail },
    gOrtho: { value: o.ortho },
    gOrthoRect: { value: new Vector4(...o.orthoRect) },
    gTile: { value: TILE },
    gDebug: { value: typeof location !== 'undefined' && new URLSearchParams(location.search).get('gdebug') === '1' ? 1 : 0 },
  };
  m.onBeforeCompile = (shader: WebGLProgramParametersWithUniforms) => {
    Object.assign(shader.uniforms, uniforms);
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERT_PARS}`)
      .replace('#include <project_vertex>', `#include <project_vertex>\n${VERT_MAIN}`);
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAG_PARS}`)
      .replace('#include <map_fragment>', `#include <map_fragment>\n${FRAG_COLOR}`)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\nroughnessFactor = gs.rough;')
      .replace('#include <metalnessmap_fragment>', '#include <metalnessmap_fragment>\nmetalnessFactor = gs.metal;')
      .replace('#include <normal_fragment_maps>', `${FRAG_NORMAL}\n#include <normal_fragment_maps>`);
  };
  m.customProgramCacheKey = () => `ground-surface${o.quest ? '-q' : ''}`;
  return m;
}
