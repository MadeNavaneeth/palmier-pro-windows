// Palmier Compositor — GPU compositing shader with per-layer blend modes.
//
// Each layer is drawn as a full-screen quad into one of two ping-pong targets.
// The fragment shader inverse-maps the pixel into layer space: outside the
// layer's quad it returns the backdrop texel verbatim, inside it samples the
// layer, applies a W3C blend function against the backdrop and the standard
// compositing equation. Opacity scales the source alpha so it fades the
// blended result (Photoshop/Premiere semantics).
//
// Blend mode indices MUST match src/shared/types/blend-mode.ts and lib.rs.
const BLEND_NORMAL: u32      = 0u;
const BLEND_MULTIPLY: u32    = 1u;
const BLEND_SCREEN: u32      = 2u;
const BLEND_OVERLAY: u32     = 3u;
const BLEND_DARKEN: u32      = 4u;
const BLEND_LIGHTEN: u32     = 5u;
const BLEND_COLOR_DODGE: u32 = 6u;
const BLEND_COLOR_BURN: u32  = 7u;
const BLEND_HARD_LIGHT: u32  = 8u;
const BLEND_SOFT_LIGHT: u32  = 9u;
const BLEND_DIFFERENCE: u32  = 10u;
const BLEND_EXCLUSION: u32   = 11u;

struct VertexOutput {
    @builtin(position) position: vec4<f32>,
};

struct LayerUniforms {
    transform_row0: vec4<f32>, // a, b, tx, _pad
    transform_row1: vec4<f32>, // c, d, ty, _pad
    params: vec4<f32>,         // opacity, canvas_width, canvas_height, blend_mode
    params2: vec4<f32>,        // wipe_mode, wipe_progress, wipe_softness, _pad
};

@group(0) @binding(0) var<uniform> layer: LayerUniforms;
@group(0) @binding(1) var layer_texture: texture_2d<f32>;
@group(0) @binding(2) var layer_sampler: sampler;
@group(0) @binding(3) var backdrop_texture: texture_2d<f32>;

var<private> QUAD_POS: array<vec2<f32>, 6> = array(
    vec2<f32>(0.0, 0.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(0.0, 1.0),
    vec2<f32>(1.0, 0.0),
    vec2<f32>(1.0, 1.0),
    vec2<f32>(0.0, 1.0),
);

// A full-screen triangle pair. The draw covers the whole target; the pass's
// scissor decides which part of it is actually shaded.
@vertex
fn vs_main(@builtin(vertex_index) idx: u32) -> VertexOutput {
    var out: VertexOutput;
    let pos = QUAD_POS[idx];
    out.position = vec4<f32>(pos.x * 2.0 - 1.0, 1.0 - pos.y * 2.0, 0.0, 1.0);
    return out;
}

// ─── Blend functions (per channel, W3C separable modes) ──────────────────────

fn soft_light_channel(cb: f32, cs: f32) -> f32 {
    if (cs <= 0.5) {
        return cb - (1.0 - 2.0 * cs) * cb * (1.0 - cb);
    }
    var d: f32;
    if (cb <= 0.25) {
        d = ((16.0 * cb - 12.0) * cb + 4.0) * cb;
    } else {
        d = sqrt(cb);
    }
    return cb + (2.0 * cs - 1.0) * (d - cb);
}

fn blend_channel(cb: f32, cs: f32, mode: u32) -> f32 {
    if (mode == BLEND_MULTIPLY) { return cb * cs; }
    if (mode == BLEND_SCREEN) { return cb + cs - cb * cs; }
    if (mode == BLEND_OVERLAY) {
        if (cb <= 0.5) { return 2.0 * cb * cs; }
        return 1.0 - 2.0 * (1.0 - cb) * (1.0 - cs);
    }
    if (mode == BLEND_DARKEN) { return min(cb, cs); }
    if (mode == BLEND_LIGHTEN) { return max(cb, cs); }
    if (mode == BLEND_COLOR_DODGE) {
        if (cb <= 0.0) { return 0.0; }
        if (cs >= 1.0) { return 1.0; }
        return min(1.0, cb / (1.0 - cs));
    }
    if (mode == BLEND_COLOR_BURN) {
        if (cb >= 1.0) { return 1.0; }
        if (cs <= 0.0) { return 0.0; }
        return 1.0 - min(1.0, (1.0 - cb) / cs);
    }
    if (mode == BLEND_HARD_LIGHT) {
        if (cs <= 0.5) { return 2.0 * cs * cb; }
        return 1.0 - 2.0 * (1.0 - cs) * (1.0 - cb);
    }
    if (mode == BLEND_SOFT_LIGHT) { return soft_light_channel(cb, cs); }
    if (mode == BLEND_DIFFERENCE) { return abs(cb - cs); }
    if (mode == BLEND_EXCLUSION) { return cb + cs - 2.0 * cb * cs; }
    return cs; // BLEND_NORMAL
}

// ─── Wipe transition mask ────────────────────────────────────────────────────
// mode: 0=none, 1=left, 2=right, 3=up, 4=down. Returns alpha multiplier 0..1.
fn wipe_mask(mode: u32, progress: f32, softness: f32, uv: vec2<f32>) -> f32 {
    if (mode == 0u) { return 1.0; }
    let soft = max(softness, 0.0001);
    if (mode == 1u) {
        let edge = progress;
        return 1.0 - smoothstep(edge - soft, edge + soft, uv.x);
    }
    if (mode == 2u) {
        let edge = 1.0 - progress;
        return smoothstep(edge - soft, edge + soft, uv.x);
    }
    if (mode == 3u) {
        let edge = progress;
        return 1.0 - smoothstep(edge - soft, edge + soft, uv.y);
    }
    if (mode == 4u) {
        let edge = 1.0 - progress;
        return smoothstep(edge - soft, edge + soft, uv.y);
    }
    return 1.0;
}

// One layer's contribution at layer-space `uv`, composited over the
// accumulated backdrop.
fn shade(uv: vec2<f32>, src: vec4<f32>, backdrop: vec4<f32>) -> vec4<f32> {
    let opacity = layer.params.x;
    let mode = u32(layer.params.w + 0.5);

    // Wipe transition mask (alpha only).
    let wipe_m = u32(layer.params2.x + 0.5);
    let mask = wipe_mask(wipe_m, layer.params2.y, layer.params2.z, uv);

    let cs = src.rgb;
    let cb = backdrop.rgb;
    let alpha_s = src.a * opacity * mask;
    let alpha_b = backdrop.a;

    // Per-channel blend.
    let blended = vec3<f32>(
        blend_channel(cb.r, cs.r, mode),
        blend_channel(cb.g, cs.g, mode),
        blend_channel(cb.b, cs.b, mode),
    );

    // W3C compositing: premultiplied output, then un-premultiply.
    let alpha_o = alpha_s + alpha_b * (1.0 - alpha_s);
    let co = alpha_s * (1.0 - alpha_b) * cs
           + alpha_s * alpha_b * blended
           + (1.0 - alpha_s) * alpha_b * cb;

    if (alpha_o <= 0.0001) {
        return vec4<f32>(0.0, 0.0, 0.0, 0.0);
    }
    return vec4<f32>(co / alpha_o, alpha_o);
}

// ─── Fragment stage ─────────────────────────────────────────────────────────
//
// The transform is inverse-mapped per fragment instead of applied to a layer
// quad in the vertex stage. That is what lets the draw cover its whole scissor
// and the pass write every pixel it scopes: outside the layer's quad the
// backdrop is copied through verbatim, so a pass never depends on what its
// target held before, and the accumulated result can ping-pong between two
// textures instead of being snapshotted into a third one before every layer.

@fragment
fn fs_main(in: VertexOutput) -> @location(0) vec4<f32> {
    // Exact texel fetch, not a filtered sample: outside the layer quad this is
    // the whole output, and it has to be the previous composite byte for byte.
    let backdrop_exact = textureLoad(backdrop_texture, vec2<i32>(in.position.xy), 0);

    let a = layer.transform_row0.x;
    let b = layer.transform_row0.y;
    let tx = layer.transform_row0.z;
    let c = layer.transform_row1.x;
    let d = layer.transform_row1.y;
    let ty = layer.transform_row1.z;
    let det = a * d - b * c;
    if (!(abs(det) > 0.0)) {
        // A singular transform rasterizes no quad, so the backdrop stands.
        return backdrop_exact;
    }
    let px = in.position.x - tx;
    let py = in.position.y - ty;
    let local = vec2<f32>((d * px - b * py) / det, (a * py - c * px) / det);
    let uv = local / vec2<f32>(textureDimensions(layer_texture));
    // Half-open, matching the CPU fallback's coverage test (and the
    // rasterizer's top-left fill rule it has to reproduce).
    if (uv.x < 0.0 || uv.x >= 1.0 || uv.y < 0.0 || uv.y >= 1.0) {
        return backdrop_exact;
    }

    // Explicit LOD 0 rather than an implicit-derivative sample: this runs
    // after a per-pixel branch, which WGSL's uniformity analysis forbids for
    // textureSample. Both textures have exactly one mip level, so the implicit
    // LOD was clamped to 0 anyway and the filtered result is the same.
    let src = textureSampleLevel(layer_texture, layer_sampler, uv, 0.0);
    let canvas = vec2<f32>(layer.params.y, layer.params.z);
    let screen_uv = in.position.xy / canvas;
    let backdrop = textureSampleLevel(backdrop_texture, layer_sampler, screen_uv, 0.0);
    return shade(uv, src, backdrop);
}
