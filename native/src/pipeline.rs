//! GPU Render Pipeline — creates the wgpu pipeline for multi-layer compositing.
//!
//! Architecture:
//! - One render pass per frame, with one draw call per layer (painter's algorithm).
//! - Each layer uploads its RGBA texture, binds its transform uniform, and draws a quad.
//! - The output render target is read back as an RGBA buffer.

use crate::geometry;
use crate::gpu;
use bytemuck::{Pod, Zeroable};
use std::borrow::Cow;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use wgpu::util::DeviceExt;

/// The colour space every composited pixel is sampled, blended and stored in.
///
/// Deliberately `Rgba8Unorm` and *not* `Rgba8UnormSrgb`. An `Srgb` texture makes
/// the hardware decode to linear light on sample and re-encode on store, so the
/// blend math in `composite.wgsl` ran in linear light while the CPU fallback and
/// the entire FFmpeg export chain blended the sRGB bytes the user authored. That
/// is exactly the preview-vs-export disagreement this engine exists to prevent:
/// `screen` of 128/255 over 90/255 rendered 148 on the GPU and 173 everywhere
/// else. The export chain is the contract, so the GPU matches it.
const COMPOSITE_FORMAT: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

// ─── Uniform struct (must match WGSL layout) ─────────────────────────────────

#[repr(C)]
#[derive(Debug, Clone, Copy, Pod, Zeroable)]
pub struct LayerUniforms {
    pub transform_row0: [f32; 4], // a, b, tx, _pad
    pub transform_row1: [f32; 4], // c, d, ty, _pad
    pub params: [f32; 4],         // opacity, canvas_width, canvas_height, _pad
    pub params2: [f32; 4],        // wipe_mode, wipe_progress, wipe_softness, _pad
}

// ─── GPU Layer descriptor (pre-parsed, with raw pixel data) ──────────────────

pub struct GpuLayer<'a> {
    pub rgba_data: Cow<'a, [u8]>,
    pub width: u32,
    pub height: u32,
    pub x: f32,
    pub y: f32,
    pub opacity: f32,
    pub rotation_deg: f32,
    pub scale_x: f32,
    pub scale_y: f32,
    pub anchor_x: f32,
    pub anchor_y: f32,
    /// Blend mode index (matches blend-mode.ts / composite.wgsl). 0 = normal.
    pub blend_mode: u32,
    /// Wipe transition: mode 0=none,1=left,2=right,3=up,4=down.
    pub wipe_mode: u32,
    pub wipe_progress: f32,
    pub wipe_softness: f32,
}

// ─── Readback ────────────────────────────────────────────────────────────────

/// How long the non-blocking readback spin runs before it escalates to one
/// real (still bounded) wait, in milliseconds.
///
/// A 1080p composite's fence normally lands within a couple of milliseconds, so
/// this budget covers the common case, and it is short enough that a wedged GPU
/// is reported rather than waited on. Measured uncontended, the value is not
/// sensitive: budgets of 0.25 ms, 1 ms and 4 ms were all within noise of each
/// other and of a plain `PollType::Wait`. It is a *budget*, not a loop bound —
/// the spin cannot outlast it, and the escalation after it is a single
/// `PollType::Wait`, so the wait is bounded twice over.
const READBACK_SPIN_BUDGET_MS: u64 = 4;

/// How many non-blocking polls run between yields.
///
/// Every pass is a `GetCompletedValue` plus three lock acquisitions. Yielding
/// periodically is what stops a spin from burning the libuv pool thread it
/// now runs on (the entry point is an `AsyncTask`) while it waits out the
/// fence. Also measured
/// as not sensitive (1, 4, 8, 32 and 128 all landed within noise), so this is
/// the smallest value that reliably hands the timeslice back.
const POLLS_BETWEEN_YIELDS: u32 = 8;

/// Where a `map_async` callback leaves its result.
///
/// A channel per frame is not the problem; the unconditional `recv()` after it
/// is. On a lost device wgpu never completes a pending map — the fence stops
/// advancing, so the submission is never triaged and the buffer is never
/// mapped (`Device::lose` says so outright: "Future calls to poll_devices will
/// continue to check the work queues until they are cleared") — so an untimed
/// receive parks the calling thread permanently. On the libuv pool thread
/// that at best exhausts the pool for every other async napi caller, and
/// with no error and no way out. A slot can be polled, so the readback can
/// give up.
#[derive(Clone, Default)]
struct MapSlot(Arc<Mutex<Option<std::result::Result<(), wgpu::BufferAsyncError>>>>);

impl MapSlot {
    /// The callback's result, if it has fired. Taken rather than copied, so a
    /// callback that fires twice cannot resurrect a completed readback.
    fn take(&self) -> Option<std::result::Result<(), wgpu::BufferAsyncError>> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    /// Whether the callback has fired, without consuming the result.
    fn landed(&self) -> bool {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).is_some()
    }

    /// Record the callback's result. `None` when one is already recorded, so
    /// the first outcome wins.
    fn set(&self, result: std::result::Result<(), wgpu::BufferAsyncError>) {
        let mut slot = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(result);
        }
    }
}

/// Readback buffers, recycled across frames.
///
/// A fresh `MAP_READ` buffer per frame is a fresh driver allocation of the
/// whole padded canvas — 8.3 MB at 1080p — and its pages arrive cold, so the
/// `get_mapped_range` below faults in the whole thing from scratch every
/// frame. Recycling makes it one allocation per canvas shape for the life of
/// the pipeline.
///
/// Two is the depth that suffices now the entry point is an `AsyncTask`:
/// overlapping calls can be in flight on the pool, but `composite` holds the
/// canvas lock for its whole body (readback included), so only one frame is
/// ever mapped at a time and a buffer is handed back before the next frame
/// acquires — a frame never finds the list empty. A deeper ring would only
/// matter if that serialization ever goes away.
const READBACK_POOL_DEPTH: usize = 2;

struct ReadbackPool {
    /// Size the pooled buffers were built for. A canvas resize invalidates
    /// them: a buffer is only reusable at the exact byte count it was mapped
    /// and read back at.
    size: u64,
    free: Vec<wgpu::Buffer>,
}

impl ReadbackPool {
    fn new() -> Self {
        Self {
            size: 0,
            free: Vec::new(),
        }
    }

    /// A buffer of `size` bytes, reused when one is free.
    fn acquire(&mut self, device: &wgpu::Device, size: u64) -> wgpu::Buffer {
        if self.size != size {
            // Drop the old ones rather than keeping them for a resize back:
            // they are megabytes of mapped-read memory each.
            self.free.clear();
            self.size = size;
        }
        if let Some(buffer) = self.free.pop() {
            return buffer;
        }
        device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("output-readback-buffer"),
            size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        })
    }

    /// Offer a buffer back once it has been unmapped.
    fn release(&mut self, buffer: wgpu::Buffer) {
        if buffer.size() == self.size && self.free.len() < READBACK_POOL_DEPTH {
            self.free.push(buffer);
        }
    }
}

/// Wait for a buffer map to land without ever parking the calling thread
/// forever, and without holding the device's locks for the whole wait.
///
/// This is a *robustness* change, not a throughput one. Measured on this
/// machine at 6 layers / 1080p over 400 frames, the spin and a plain
/// `PollType::Wait` are within noise of each other (medians 9.20 vs
/// 9.09 ms/frame) — a D3D12 `PollType::Wait` parks on
/// `SetEventOnCompletion`, so it never burned a core to begin with. What it did
/// do was make the outcome unbounded:
///
/// - `PollType::Wait` blocks inside wgpu-core's `Device::maintain` while
///   holding the device's snatch lock, its fence read lock *and* the queue's
///   lifetime-tracker mutex, for up to the 60 s timeout passed here
///   (wgpu 24's built-in `CLEANUP_WAIT_MS`; `PollType` makes the timeout
///   caller-specified), and it returns "not done" rather than failing when
///   that expires. The old code then called
///   `rx.recv()`, which has no timeout at all — and on a lost device the
///   callback never fires, because `Device::lose` leaves the queue submissions
///   untriaged ("future calls to poll_devices will continue to check the work
///   queues until they are cleared") and the fence stops advancing. So the
///   failure mode of the old path was a permanently parked calling thread
///   with no error, not a slow frame.
/// - `PollType::Poll` takes the same three locks for one non-blocking pass and
///   releases them, so a poll can be abandoned and a genuine failure reported.
///
/// Hence the shape: a bounded spin, then one real (still bounded) wait, then an
/// error the caller can act on by dropping the device and rebuilding. The spin
/// is what makes the wait interruptible; the escalation is what keeps the
/// common case cheap.
fn await_mapped(
    device: &wgpu::Device,
    slot: &MapSlot,
    generation: u64,
) -> std::result::Result<(), String> {
    /// A landed callback is the answer. An absent one is either a device that
    /// went away -- in which case wgpu will *never* complete the map, so waiting
    /// longer is exactly wrong -- or a fence that has stopped advancing.
    ///
    /// Loss is judged against `generation` — the device this readback was
    /// submitted to — not the global flag: a concurrent recovery may already
    /// have cleared that flag for its successor device, and reporting this
    /// task's loss as a plain timeout would make the JS side latch the addon
    /// off for the session over a loss that was already recovered from.
    fn settle(
        taken: Option<std::result::Result<(), wgpu::BufferAsyncError>>,
        generation: u64,
    ) -> std::result::Result<(), String> {
        match taken {
            Some(result) => result.map_err(|e| format!("Buffer map failed: {e}")),
            None if gpu::is_lost_for(generation) => Err(gpu::device_lost_message(
                &gpu::lost_reason().unwrap_or_else(|| "lost during the readback".to_string()),
            )),
            None => Err(format!(
                "Readback did not complete within {READBACK_SPIN_BUDGET_MS}ms"
            )),
        }
    }

    let deadline = Instant::now() + Duration::from_millis(READBACK_SPIN_BUDGET_MS);
    let mut passes: u32 = 0;
    loop {
        if slot.landed() {
            return settle(slot.take(), generation);
        }
        // Checked before the escalation, not after it. On a lost device the
        // map callback is never invoked, so the only outcomes are "spin until
        // the budget expires" and "sit in a `PollType::Wait` for up to 60 s
        // waiting for a fence that will never advance". Both park the calling
        // (pool) thread indefinitely; the first check here turns the second
        // into an immediate, reportable failure.
        if gpu::is_lost_for(generation) || Instant::now() >= deadline {
            if !gpu::is_lost_for(generation) {
                let _ = device.poll(wgpu::PollType::Wait {
                    submission_index: None,
                    timeout: Some(Duration::from_secs(60)),
                });
            }
            return settle(slot.take(), generation);
        }
        let _ = device.poll(wgpu::PollType::Poll);
        passes = passes.wrapping_add(1);
        if passes % POLLS_BETWEEN_YIELDS == 0 {
            std::thread::yield_now();
        }
    }
}

/// Bytes a padded readback buffer of `height` rows occupies.
///
/// u64 math for the same reason `lib.rs::rgba_len` uses it: the buffer has to
/// be byte-exact, and a `u32` product that wrapped would be a plausible-looking
/// allocation rather than a reported error.
fn readback_buffer_size(padded_bytes_per_row: u32, height: u32) -> u64 {
    u64::from(padded_bytes_per_row) * u64::from(height)
}

/// Copy the canvas out of a mapped readback buffer, dropping the 256-byte row
/// padding wgpu requires of a texture→buffer copy.
///
/// Stride and width are separate arguments rather than one derived from the
/// other: the padding is the entire reason this exists, and a stride that
/// disagrees with what the buffer was written at is exactly the failure that
/// comes back as *shifted pixels* rather than as an error.
///
/// At 1080p there is no padding to drop — 1920 * 4 = 7680 = 30 * 256 — so the
/// per-row walk degenerates into 1080 `extend_from_slice` calls that between
/// them move exactly the bytes one `to_vec` would. Measured against the same
/// mapped buffer in one process, 12 interleaved batches of 30, the walk cost
/// 13-18% of the de-pad (95% CI on the paired delta excluded zero in all three
/// runs, roughly -0.37 ms at 1080p). A user does not see 18%: the same
/// measurement run end to end through `composite` could not resolve the change
/// at 1 or 6 layers, because the GPU readback wait varies by more than a
/// millisecond frame to frame. The saving is real, it is just small next to the
/// wait it sits behind.
///
/// The frame cannot go without a copy at all, which is why this is a stride
/// fast path and not a hand-off. The source is a driver-owned `MAP_READ` range
/// that is unmapped and recycled the instant `composite` returns, and the frame
/// itself is owned by JS — so a `Vec` the two sides can share has to be built,
/// and there is no sound way to build one without the copy.
///
/// What the fast path leaves behind is the 8.3 MB allocation, not the copy: in
/// the same harness, de-padding into an already-allocated `Vec` rather than a
/// fresh one runs at a third of the cost. That allocation is not removable
/// either, because the buffer's ownership leaves for JS and never comes back.
/// `measure_depad_against_the_row_loop_at_1080p` reproduces both numbers.
fn depad_rows(mapped: &[u8], width: u32, height: u32, stride: u32) -> Vec<u8> {
    let row_bytes = (width * 4) as usize;
    if stride as usize == row_bytes {
        // The stride *is* the row width, so the frame is the first
        // `row_bytes * height` bytes of the buffer and there is no gap to skip.
        #[cfg(test)]
        note_fast_path();
        return mapped[..row_bytes * height as usize].to_vec();
    }
    let mut out = Vec::with_capacity(row_bytes * height as usize);
    for row in 0..height as usize {
        let start = row * stride as usize;
        out.extend_from_slice(&mapped[start..start + row_bytes]);
    }
    out
}

// Test cases execute in parallel. A counter shared between their threads
// cannot prove which invocation took the fast path.
#[cfg(test)]
std::thread_local! {
    /// How many frames have taken the aligned fast path, and what it is worth.
    ///
    /// Test-only. The output of both branches is byte-identical, so "the fast path
    /// returns the right bytes" and "the row loop returns the right bytes" are
    /// indistinguishable from the outside; this counter is what lets a test assert
    /// that the fast path *ran*, which is the claim being made. `#[cfg(test)]`, so
    /// the shipped build carries neither the counter nor the call.
    static FAST_PATH_HITS: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
fn note_fast_path() {
    FAST_PATH_HITS.with(|hits| hits.set(hits.get().wrapping_add(1)));
}

#[cfg(test)]
fn fast_path_hits() -> u32 {
    FAST_PATH_HITS.with(std::cell::Cell::get)
}

// ─── Pipeline state ──────────────────────────────────────────────────────────

/// The full-canvas pair a frame renders into, kept across frames.
///
/// Both are megabytes of VRAM at 1080p, and creating them per frame made every
/// frame pay two driver allocations. They are only valid for one canvas size;
/// a resize replaces the pair.
///
/// Both textures carry the same roles because the composite alternates which
/// one is the render target and which one is sampled as the backdrop.
struct CanvasTargets {
    width: u32,
    height: u32,
    a: wgpu::Texture,
    a_view: wgpu::TextureView,
    b: wgpu::Texture,
    b_view: wgpu::TextureView,
}

/// Screen-space pixel bounds of a layer's transformed quad, clamped to the
/// canvas.
///
/// Two uses. `None` means the quad does not intersect the canvas at all, so
/// the layer cannot contribute a pixel and its upload and draw are skipped.
/// Otherwise the box is half of the scissor a composite pass is limited to (the
/// union with the previous layer's box): outside that union the ping-pong target
/// already holds exactly the backdrop, so only the union has to be shaded.
///
/// A non-finite transform cannot be bounded; it falls back to the whole canvas
/// so the result matches the unbounded path instead of silently dropping a
/// layer.
fn layer_screen_bounds(
    transform: &crate::geometry::AffineMatrix,
    layer_width: f32,
    layer_height: f32,
    canvas_width: u32,
    canvas_height: u32,
) -> Option<(u32, u32, u32, u32)> {
    let m = &transform.0;
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;

    for (lx, ly) in [
        (0.0, 0.0),
        (layer_width, 0.0),
        (0.0, layer_height),
        (layer_width, layer_height),
    ] {
        let x = m[0][0] * lx + m[0][1] * ly + m[0][2];
        let y = m[1][0] * lx + m[1][1] * ly + m[1][2];
        min_x = min_x.min(x);
        min_y = min_y.min(y);
        max_x = max_x.max(x);
        max_y = max_y.max(y);
    }

    if !(min_x.is_finite() && min_y.is_finite() && max_x.is_finite() && max_y.is_finite()) {
        return Some((0, 0, canvas_width, canvas_height));
    }

    // A fragment is shaded when its centre falls inside the quad, so the box
    // from floor(min) to ceil(max) covers every fragment the pass can write.
    let x0 = min_x.floor().max(0.0) as u32;
    let y0 = min_y.floor().max(0.0) as u32;
    let x1 = max_x.ceil().min(canvas_width as f32) as u32;
    let y1 = max_y.ceil().min(canvas_height as f32) as u32;

    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    Some((x0, y0, x1 - x0, y1 - y0))
}

pub struct CompositorPipeline {
    /// Generation of the device this pipeline was built for, so a readback
    /// can classify a failure against its own device even after a recovery
    /// has installed a successor (see `gpu::is_lost_for`).
    device_generation: u64,
    render_pipeline: wgpu::RenderPipeline,
    bind_group_layout: wgpu::BindGroupLayout,
    sampler: wgpu::Sampler,
    readback: Mutex<ReadbackPool>,
    /// Reused ping-pong target pair, keyed by canvas size.
    canvas: Mutex<Option<CanvasTargets>>,
}

impl CompositorPipeline {
    pub fn new(device: &wgpu::Device, device_generation: u64) -> Self {
        let shader_source = include_str!("shaders/composite.wgsl");
        let shader_module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("compositor-shader"),
            source: wgpu::ShaderSource::Wgsl(shader_source.into()),
        });

        let bind_group_layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
            label: Some("layer-bind-group-layout"),
            entries: &[
                // Uniform buffer
                wgpu::BindGroupLayoutEntry {
                    binding: 0,
                    visibility: wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Buffer {
                        ty: wgpu::BufferBindingType::Uniform,
                        has_dynamic_offset: false,
                        min_binding_size: None,
                    },
                    count: None,
                },
                // Texture
                wgpu::BindGroupLayoutEntry {
                    binding: 1,
                    visibility: wgpu::ShaderStages::VERTEX | wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
                // Sampler
                wgpu::BindGroupLayoutEntry {
                    binding: 2,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
                    count: None,
                },
                // Backdrop texture (accumulated composite, for blend modes)
                wgpu::BindGroupLayoutEntry {
                    binding: 3,
                    visibility: wgpu::ShaderStages::FRAGMENT,
                    ty: wgpu::BindingType::Texture {
                        sample_type: wgpu::TextureSampleType::Float { filterable: true },
                        view_dimension: wgpu::TextureViewDimension::D2,
                        multisampled: false,
                    },
                    count: None,
                },
            ],
        });

        let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
            label: Some("compositor-pipeline-layout"),
            bind_group_layouts: &[Some(&bind_group_layout)],
            immediate_size: 0,
        });

        let render_pipeline = device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
            label: Some("compositor-render-pipeline"),
            layout: Some(&pipeline_layout),
            vertex: wgpu::VertexState {
                module: &shader_module,
                entry_point: Some("vs_main"),
                buffers: &[], // no vertex buffers — positions from vertex_index
                compilation_options: Default::default(),
            },
            primitive: wgpu::PrimitiveState {
                topology: wgpu::PrimitiveTopology::TriangleList,
                ..Default::default()
            },
            depth_stencil: None,
            multisample: wgpu::MultisampleState::default(),
            fragment: Some(wgpu::FragmentState {
                module: &shader_module,
                entry_point: Some("fs_main"),
                targets: &[Some(wgpu::ColorTargetState {
                    format: COMPOSITE_FORMAT,
                    // Compositing is done entirely in the fragment shader (it reads
                    // the backdrop and outputs the final pixel), so the fixed-function
                    // blender just replaces the destination.
                    blend: Some(wgpu::BlendState::REPLACE),
                    write_mask: wgpu::ColorWrites::ALL,
                })],
                compilation_options: Default::default(),
            }),
            multiview_mask: None,
            cache: None,
        });

        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("layer-sampler"),
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Nearest,
            ..Default::default()
        });

        Self {
            device_generation,
            render_pipeline,
            bind_group_layout,
            sampler,
            readback: Mutex::new(ReadbackPool::new()),
            canvas: Mutex::new(None),
        }
    }

    /// The recycled readback buffers.
    ///
    /// A poisoned lock is recovered rather than propagated: the only thing lost
    /// is the free list, and `create_buffer` under it can panic on a wgpu
    /// validation failure, which would otherwise turn a reported validation
    /// error into a permanently broken compositor.
    fn readback(&self) -> MutexGuard<'_, ReadbackPool> {
        self.readback.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Composite multiple layers into an RGBA output buffer.
    /// Layers should be sorted by z_index (lowest first = painted first).
    ///
    /// The two full-canvas targets ping-pong: pass `i` renders into one while
    /// sampling the other, then they swap roles. The draw is a full-screen
    /// quad and the fragment shader inverse-maps the layer, copying the
    /// backdrop through verbatim outside the layer's quad -- so a pass never
    /// depends on what its target held before, and not one layer needs a
    /// backdrop snapshot copied out of the render target it is about to write.
    ///
    /// Each pass is scissored to `bbox(previous quad ∪ this quad)` instead of
    /// covering the canvas: the two targets cannot differ outside the region
    /// the previous pass wrote, so outside that union the target already holds
    /// exactly the backdrop the pass would copy into it. The union composites
    /// the current quad and patches the rest from the backdrop. Pass 0 is
    /// scissored to its own quad because both targets are cleared first.
    ///
    /// Which texture is the final result depends only on how many layers
    /// actually drew, so the readback follows the parity of the pass count.
    pub fn composite(
        &self,
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        layers: &[GpuLayer<'_>],
        output_width: u32,
        output_height: u32,
    ) -> Result<Vec<u8>, String> {
        let mut canvas_guard = self.canvas.lock().unwrap_or_else(|e| e.into_inner());
        let needs_targets = !matches!(
            canvas_guard.as_ref(),
            Some(c) if c.width == output_width && c.height == output_height
        );
        if needs_targets {
            let size = wgpu::Extent3d {
                width: output_width,
                height: output_height,
                depth_or_array_layers: 1,
            };
            let usage = wgpu::TextureUsages::RENDER_ATTACHMENT
                | wgpu::TextureUsages::COPY_SRC
                | wgpu::TextureUsages::TEXTURE_BINDING;
            let make = |label: &str| {
                device.create_texture(&wgpu::TextureDescriptor {
                    label: Some(label),
                    size,
                    mip_level_count: 1,
                    sample_count: 1,
                    dimension: wgpu::TextureDimension::D2,
                    format: COMPOSITE_FORMAT,
                    usage,
                    view_formats: &[],
                    texture_binding_view_dimension: None,
                })
            };
            let a = make("composite-texture-a");
            let b = make("composite-texture-b");
            *canvas_guard = Some(CanvasTargets {
                width: output_width,
                height: output_height,
                a_view: a.create_view(&wgpu::TextureViewDescriptor::default()),
                a,
                b_view: b.create_view(&wgpu::TextureViewDescriptor::default()),
                b,
            });
        }
        let canvas = canvas_guard
            .as_ref()
            .expect("canvas targets were just built");

        let mut encoder = device.create_command_encoder(&wgpu::CommandEncoderDescriptor {
            label: Some("compositor-encoder"),
        });

        // Both targets start as TRANSPARENT black: B is the first pass's
        // backdrop, so blend modes only take effect against real layer content
        // (W3C semantics; matches CPU fallback), and pass 0 is scissored to its
        // own quad, so A must start transparent too or last frame's pixels
        // would survive outside every layer's box.
        fn clear(view: &wgpu::TextureView) -> wgpu::RenderPassColorAttachment<'_> {
            wgpu::RenderPassColorAttachment {
                view,
                depth_slice: None,
                resolve_target: None,
                ops: wgpu::Operations {
                    load: wgpu::LoadOp::Clear(wgpu::Color {
                        r: 0.0,
                        g: 0.0,
                        b: 0.0,
                        a: 0.0,
                    }),
                    store: wgpu::StoreOp::Store,
                },
            }
        }
        {
            let attachments = [Some(clear(&canvas.a_view)), Some(clear(&canvas.b_view))];
            let _pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some("clear-pass"),
                color_attachments: &attachments,
                depth_stencil_attachment: None,
                ..Default::default()
            });
        }

        // Pass 0 writes A sampling B, pass 1 writes B sampling A, and so on.
        let mut target_is_a = true;
        // Where the last drawn layer's quad was, so a pass knows the only
        // region in which the target can disagree with the backdrop.
        let mut previous_bounds: Option<(u32, u32, u32, u32)> = None;

        for layer in layers {
            if layer.opacity <= 0.0 || layer.rgba_data.is_empty() {
                continue;
            }

            let transform = geometry::affine_transform(
                layer.x,
                layer.y,
                layer.width as f32,
                layer.height as f32,
                layer.rotation_deg,
                layer.scale_x,
                layer.scale_y,
                layer.anchor_x,
                layer.anchor_y,
            );

            let Some(bounds) = layer_screen_bounds(
                &transform,
                layer.width as f32,
                layer.height as f32,
                output_width,
                output_height,
            ) else {
                continue;
            };

            let tex = device.create_texture(&wgpu::TextureDescriptor {
                label: Some("layer-texture"),
                size: wgpu::Extent3d {
                    width: layer.width,
                    height: layer.height,
                    depth_or_array_layers: 1,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format: COMPOSITE_FORMAT,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
                texture_binding_view_dimension: None,
            });
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture: &tex,
                    mip_level: 0,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                layer.rgba_data.as_ref(),
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(layer.width * 4),
                    rows_per_image: Some(layer.height),
                },
                wgpu::Extent3d {
                    width: layer.width,
                    height: layer.height,
                    depth_or_array_layers: 1,
                },
            );
            let tex_view = tex.create_view(&wgpu::TextureViewDescriptor::default());

            let uniforms = LayerUniforms {
                transform_row0: [transform.0[0][0], transform.0[0][1], transform.0[0][2], 0.0],
                transform_row1: [transform.0[1][0], transform.0[1][1], transform.0[1][2], 0.0],
                params: [
                    layer.opacity,
                    output_width as f32,
                    output_height as f32,
                    layer.blend_mode as f32,
                ],
                params2: [
                    layer.wipe_mode as f32,
                    layer.wipe_progress,
                    layer.wipe_softness,
                    0.0,
                ],
            };

            let uniform_buffer = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("layer-uniform-buffer"),
                contents: bytemuck::cast_slice(&[uniforms]),
                usage: wgpu::BufferUsages::UNIFORM,
            });

            // The target is this pass's destination, the backdrop is the
            // previous pass's result -- never the same texture.
            let (target_view, backdrop_view) = if target_is_a {
                (&canvas.a_view, &canvas.b_view)
            } else {
                (&canvas.b_view, &canvas.a_view)
            };

            let bind_group = device.create_bind_group(&wgpu::BindGroupDescriptor {
                label: Some("layer-bind-group"),
                layout: &self.bind_group_layout,
                entries: &[
                    wgpu::BindGroupEntry {
                        binding: 0,
                        resource: uniform_buffer.as_entire_binding(),
                    },
                    wgpu::BindGroupEntry {
                        binding: 1,
                        resource: wgpu::BindingResource::TextureView(&tex_view),
                    },
                    wgpu::BindGroupEntry {
                        binding: 2,
                        resource: wgpu::BindingResource::Sampler(&self.sampler),
                    },
                    wgpu::BindGroupEntry {
                        binding: 3,
                        resource: wgpu::BindingResource::TextureView(backdrop_view),
                    },
                ],
            });

            {
                let mut pass = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                    label: Some("layer-pass"),
                    color_attachments: &[Some(wgpu::RenderPassColorAttachment {
                        view: target_view,
                        depth_slice: None,
                        resolve_target: None,
                        ops: wgpu::Operations {
                            // The pass writes every pixel inside its scissor
                            // and leaves the rest alone, so Load is exactly
                            // what preserves the region the scissor excludes.
                            load: wgpu::LoadOp::Load,
                            store: wgpu::StoreOp::Store,
                        },
                    })],
                    depth_stencil_attachment: None,
                    ..Default::default()
                });

                pass.set_pipeline(&self.render_pipeline);
                pass.set_bind_group(0, &bind_group, &[]);
                // Only the previous quad (where the targets can differ)
                // and this one (where the pass writes) need shading.
                let (x, y, w, h) = match previous_bounds {
                    Some((px, py, pw, ph)) => {
                        let x0 = px.min(bounds.0);
                        let y0 = py.min(bounds.1);
                        let x1 = (px + pw).max(bounds.0 + bounds.2);
                        let y1 = (py + ph).max(bounds.1 + bounds.3);
                        (x0, y0, x1 - x0, y1 - y0)
                    }
                    None => bounds,
                };
                pass.set_scissor_rect(x, y, w, h);
                pass.draw(0..6, 0..1);
            }

            previous_bounds = Some(bounds);
            target_is_a = !target_is_a;
        }

        // After the loop `target_is_a` names the texture the *next* pass
        // would write, so the result is the other one -- and with no pass at
        // all that is the cleared B.
        let final_texture = if target_is_a { &canvas.b } else { &canvas.a };

        let bytes_per_row = output_width * 4;
        let padded_bytes_per_row = padded_bytes_per_row(bytes_per_row);
        let output_buffer_size = readback_buffer_size(padded_bytes_per_row, output_height);
        let output_buffer = self.readback().acquire(device, output_buffer_size);

        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: final_texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &output_buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(padded_bytes_per_row),
                    rows_per_image: Some(output_height),
                },
            },
            wgpu::Extent3d {
                width: output_width,
                height: output_height,
                depth_or_array_layers: 1,
            },
        );

        queue.submit(std::iter::once(encoder.finish()));

        let buffer_slice = output_buffer.slice(..);
        let slot = MapSlot::default();
        buffer_slice.map_async(wgpu::MapMode::Read, {
            let slot = slot.clone();
            move |result| slot.set(result)
        });
        await_mapped(device, &slot, self.device_generation)?;

        let frame = {
            let mapped = buffer_slice
                .get_mapped_range()
                .map_err(|e| format!("Buffer readback range failed: {e}"))?;
            depad_rows(&mapped, output_width, output_height, padded_bytes_per_row)
        };
        output_buffer.unmap();

        self.readback().release(output_buffer);

        Ok(frame)
    }
}

/// Row stride of a texture→buffer copy, padded to wgpu's 256-byte
/// `COPY_BYTES_PER_ROW_ALIGNMENT`. A stride that is not padded does not fail
/// loudly -- it validates the copy as reading past each row and returns
/// shifted pixels -- so the rule is worth pinning on its own.
fn padded_bytes_per_row(bytes_per_row: u32) -> u32 {
    (bytes_per_row + 255) & !255
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readback_rows_are_padded_to_256_bytes() {
        // Already aligned (1920 * 4 = 7680 = 30 * 256).
        assert_eq!(padded_bytes_per_row(1920 * 4), 7680);
        // One pixel: 4 bytes becomes a full 256-byte row.
        assert_eq!(padded_bytes_per_row(4), 256);
        assert_eq!(padded_bytes_per_row(100 * 4), 512);
        assert_eq!(padded_bytes_per_row(101 * 4), 512);
    }

    #[test]
    fn every_padded_stride_is_a_multiple_of_the_alignment() {
        for width in 1..=1024u32 {
            assert_eq!(padded_bytes_per_row(width * 4) % 256, 0, "width {width}");
        }
    }

    /// A readback buffer is reused only at the exact byte count it was mapped
    /// and read at, so the size has to be a plain product of the padded stride
    /// and the row count — never the unpadded row width, which would leave the
    /// last row of every non-aligned canvas past the end of the buffer.
    #[test]
    fn a_readback_buffer_is_the_padded_stride_times_the_rows() {
        let size = |width: u32, height: u32| {
            readback_buffer_size(padded_bytes_per_row(width * 4), height)
        };

        // 1080p happens to be aligned, so it cannot catch the difference...
        assert_eq!(size(1920, 1080), 7680 * 1080);
        // ...which is exactly why a non-aligned canvas is the one that has to.
        assert_eq!(size(101, 2), 512 * 2);
        assert_eq!(size(1, 1), 256);
        // Not the unpadded product: 101 * 4 = 404, not 512.
        assert!(size(101, 2) > 404 * 2);
    }

    /// The largest canvas wgpu's default limits allow, as a readback size. The
    /// old expression computed this product in `u32` and widened the result,
    /// which happens to fit at 8192 x 8192 (268435456) and would wrap into a
    /// plausible-looking short allocation the moment the limits were raised.
    /// Pinning the number keeps the buffer big enough either way.
    #[test]
    fn a_readback_buffer_is_padded_stride_times_rows_at_the_largest_canvas() {
        let max = wgpu::Limits::default().max_texture_dimension_2d;
        let stride = padded_bytes_per_row(max * 4);

        assert_eq!(
            readback_buffer_size(stride, max),
            u64::from(stride) * u64::from(max)
        );
    }

    /// A synthetic mapped readback buffer, one distinguishable value per pixel
    /// so a wrong stride shows up as a specific wrong row rather than as a
    /// plausible gradient. Under 256 pixels every value is also its own index,
    /// so a shift cannot hide behind a u8 wrap; wider canvases are only ever
    /// compared against a second de-pad of the same buffer, where the absolute
    /// value does not matter.
    fn padded_frame(width: u32, height: u32) -> (Vec<u8>, u32) {
        let stride = padded_bytes_per_row(width * 4);
        let mut mapped = vec![0u8; stride as usize * height as usize];
        for row in 0..height {
            for col in 0..width {
                let offset = row as usize * stride as usize + col as usize * 4;
                mapped[offset] = (row * width + col + 1) as u8;
                mapped[offset + 3] = 255;
            }
        }
        (mapped, stride)
    }

    #[test]
    fn de_padding_keeps_every_row_of_a_padded_readback() {
        let (mapped, stride) = padded_frame(101, 2);

        let frame = depad_rows(&mapped, 101, 2, stride);

        assert_eq!(frame.len(), 101 * 2 * 4, "the renderer only accepts canvas-sized frames");
        for (index, channel) in frame.chunks(4).enumerate() {
            assert_eq!(channel[0], index as u8 + 1, "pixel {index}");
            assert_eq!(channel[3], 255);
        }
    }

    #[test]
    fn a_parallel_depad_does_not_change_this_threads_branch_counter() {
        let before = fast_path_hits();
        std::thread::spawn(|| {
            let (mapped, stride) = padded_frame(64, 2);
            assert_eq!(stride, 64 * 4);
            let before = fast_path_hits();
            assert_eq!(depad_rows(&mapped, 64, 2, stride), mapped);
            assert_eq!(fast_path_hits(), before + 1);
        })
        .join()
        .expect("parallel depad completed");

        // The other thread really copied an aligned frame, but it must not
        // affect this test's before/after assertion.
        assert_eq!(fast_path_hits(), before);
        let (mapped, stride) = padded_frame(64, 2);
        assert_eq!(depad_rows(&mapped, 64, 2, stride), mapped);
        assert_eq!(fast_path_hits(), before + 1);
    }

    #[test]
    fn de_padding_is_a_no_op_when_the_stride_is_the_row_width() {
        // An aligned canvas has no padding to remove, and the copy must still
        // be byte-exact rather than shifted by a row.
        let (mapped, stride) = padded_frame(1920, 2);
        assert_eq!(stride, 1920 * 4);

        let before = fast_path_hits();
        let frame = depad_rows(&mapped, 1920, 2, stride);

        assert_eq!(frame, mapped);
        // Equal bytes are what *both* branches produce, so this alone cannot
        // show the fast path ran — the depad walks the rows, so an aligned
        // canvas it skipped is a copy the frame no longer pays for.
        assert_eq!(
            fast_path_hits(),
            before + 1,
            "an aligned stride must not fall through to the per-row walk"
        );
    }

    /// The fast path is an optimisation, so the only property that makes it
    /// safe is that it is indistinguishable from the walk it replaces. Every
    /// canvas shape the readback can produce has to come back byte-for-byte
    /// the same from both, including the unaligned one where the two genuinely
    /// read different bytes out of the buffer.
    #[test]
    fn the_aligned_fast_path_agrees_with_the_row_walk_byte_for_byte() {
        // 1920 is 256-byte aligned (stride == row width), 1281 is not (512-byte
        // stride over a 5124-byte row), and 3 exercises a stride of several
        // whole rows for a canvas smaller than the alignment.
        for width in [1920u32, 1281, 3] {
            let (mapped, stride) = padded_frame(width, 2);
            let expected = row_loop_depad(&mapped, width, 2, stride);

            let fast = depad_rows(&mapped, width, 2, stride);

            assert_eq!(fast, expected, "{width} px wide");
            assert_eq!(fast.len(), width as usize * 2 * 4, "{width} px wide");
        }
    }

    /// A canvas whose row width is not a multiple of 256 is the case the fast
    /// path must *not* take, and the one that reaches the unaligned branch most
    /// often in practice: 1281x721 is what a window snapped to a non-integer
    /// device pixel ratio produces. The padding bytes are filled with the same
    /// value the rows use for alpha, so a frame that leaked the gap would be
    /// the right length and the wrong content.
    #[test]
    fn an_unaligned_row_width_still_drops_its_padding() {
        let (mapped, stride) = padded_frame(1281, 721);

        assert_ne!(stride, 1281 * 4, "1281 px is not a whole number of 256-byte rows");
        assert_eq!(stride, 5376, "5124 bytes of row padded up to 21 whole rows");
        assert_eq!(stride - 1281 * 4, 252, "so there really is a gap to drop");

        let before = fast_path_hits();
        let frame = depad_rows(&mapped, 1281, 721, stride);

        assert_eq!(frame, row_loop_depad(&mapped, 1281, 721, stride));
        assert_eq!(frame.len(), 1281 * 721 * 4);
        assert_eq!(fast_path_hits(), before, "the gap is real, so there is no fast path");
        for (index, channel) in frame.chunks(4).enumerate() {
            assert_eq!(channel[3], 255, "row padding leaked into pixel {index}");
        }
    }

    #[test]
    fn de_padding_drops_the_gap_itself_not_just_its_length() {
        // The padding bytes are garbage; if they leaked into the frame the
        // output would be the wrong length or contain the filler.
        let (mut mapped, stride) = padded_frame(3, 1);
        assert_eq!(stride, 256, "3 pixels is one 256-byte row");
        for byte in &mut mapped[12..] {
            *byte = 0xEE;
        }

        assert_eq!(depad_rows(&mapped, 3, 1, stride), vec![1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255]);
    }

    /// The map slot is what makes the wait abortable, so it has to behave like
    /// a one-shot latch: nothing to take before the callback fires, the
    /// outcome exactly once, and a second callback cannot replace it.
    #[test]
    fn the_map_slot_yields_its_result_exactly_once() {
        let slot = MapSlot::default();
        assert!(slot.take().is_none(), "nothing before the callback");

        slot.set(Ok(()));
        assert!(slot.take().is_some(), "the outcome after the callback");
        assert!(slot.take().is_none(), "and not again");

        slot.set(Err(wgpu::BufferAsyncError));
        slot.set(Ok(()));
        assert!(matches!(slot.take(), Some(Err(wgpu::BufferAsyncError))));
    }

    /// A slot handed to the `map_async` closure is a clone of the one the
    /// waiter polls, which is the only thing making the poll possible.
    #[test]
    fn a_map_slot_clone_shares_one_slot() {
        let slot = MapSlot::default();
        let callback_side = slot.clone();

        callback_side.set(Ok(()));

        assert!(slot.take().is_some());
    }

    /// The colour space is a parity contract, not a taste call. Export blends
    /// the sRGB bytes, so a GPU that decodes to linear light on sample would
    /// render a different preview from the file it delivers.
    #[test]
    fn the_compositor_does_not_blend_in_linear_light() {
        assert_ne!(
            COMPOSITE_FORMAT,
            wgpu::TextureFormat::Rgba8UnormSrgb,
            "{COMPOSITE_FORMAT:?} would blend in linear light"
        );
    }

    /// The uniform block is four WGSL `vec4<f32>`s. Both sides have to agree:
    /// a struct the shader cannot read as four vectors binds to garbage.
    #[test]
    fn the_layer_uniform_block_matches_the_wgsl_layout() {
        assert_eq!(std::mem::size_of::<LayerUniforms>(), 64);
        assert_eq!(std::mem::align_of::<LayerUniforms>(), 4);
        let uniforms = LayerUniforms {
            transform_row0: [1.0, 2.0, 3.0, 0.0],
            transform_row1: [4.0, 5.0, 6.0, 0.0],
            params: [7.0, 8.0, 9.0, 10.0],
            params2: [11.0, 12.0, 13.0, 0.0],
        };
        let bytes = bytemuck::bytes_of(&uniforms);
        // transform_row0, transform_row1, params, params2 at 16-byte strides.
        assert_eq!(&bytes[0..4], &1.0f32.to_ne_bytes());
        assert_eq!(&bytes[16..20], &4.0f32.to_ne_bytes());
        assert_eq!(&bytes[32..36], &7.0f32.to_ne_bytes());
        assert_eq!(&bytes[48..52], &11.0f32.to_ne_bytes());
        assert_eq!(&bytes[64 - 4..64], &0.0f32.to_ne_bytes());
    }

    // ── Measurement harness ──────────────────────────────────────────────────
    //
    // Scratch: run with `cargo test --release -- --ignored --nocapture
    // measure_`. Kept out of the default run because it needs a device and
    // takes ~a minute.

    /// The de-padding as it was written before the fast path, kept verbatim so
    /// the two forms can be run against the *same* mapped memory in one
    /// process. Interleaving them is what makes the delta trustworthy: absolute
    /// times on this machine drift ~25% between runs, so only the paired
    /// within-run difference carries information.
    fn row_loop_depad(mapped: &[u8], width: u32, height: u32, stride: u32) -> Vec<u8> {
        let row_bytes = (width * 4) as usize;
        let mut out = Vec::with_capacity(row_bytes * height as usize);
        for row in 0..height as usize {
            let start = row * stride as usize;
            out.extend_from_slice(&mapped[start..start + row_bytes]);
        }
        out
    }

    /// A mapped, GPU-written readback buffer of the same shape the pipeline
    /// composites into, so the copy is measured out of the memory it actually
    /// copies out of (driver-owned, host-visible) rather than out of a `Vec`.
    fn mapped_readback(
        device: &wgpu::Device,
        queue: &wgpu::Queue,
        width: u32,
        height: u32,
    ) -> (wgpu::Buffer, u32) {
        let stride = padded_bytes_per_row(width * 4);
        let size = readback_buffer_size(stride, height);
        let texture = device.create_texture(&wgpu::TextureDescriptor {
            label: Some("measure-source"),
            size: wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: COMPOSITE_FORMAT,
            usage: wgpu::TextureUsages::COPY_DST | wgpu::TextureUsages::COPY_SRC,
            view_formats: &[],
            texture_binding_view_dimension: None,
        });
        let pixels: Vec<u8> = (0..(width as usize * height as usize * 4))
            .map(|i| (i % 251) as u8)
            .collect();
        queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            &pixels,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(width * 4),
                rows_per_image: Some(height),
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        let buffer = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("measure-readback"),
            size,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(stride),
                    rows_per_image: Some(height),
                },
            },
            wgpu::Extent3d {
                width,
                height,
                depth_or_array_layers: 1,
            },
        );
        queue.submit(std::iter::once(encoder.finish()));
        let slice = buffer.slice(..);
        slice.map_async(wgpu::MapMode::Read, |_| {});
        let _ = device.poll(wgpu::PollType::Wait {
            submission_index: None,
            timeout: Some(Duration::from_secs(60)),
        });
        (buffer, stride)
    }

    fn median(values: &mut [f64]) -> f64 {
        values.sort_by(|a, b| a.partial_cmp(b).unwrap());
        let mid = values.len() / 2;
        if values.len().is_multiple_of(2) {
            (values[mid - 1] + values[mid]) / 2.0
        } else {
            values[mid]
        }
    }

    /// Percentile of an already-sorted slice.
    fn percentile(sorted: &[f64], p: f64) -> f64 {
        let idx = ((sorted.len() - 1) as f64 * p).round() as usize;
        sorted[idx]
    }

    /// 95% bootstrap CI on `median(b) - median(a)` for paired per-batch
    /// medians, by resampling whole batches (not samples) with replacement.
    /// Signed the same way as the printed delta, so a negative interval means
    /// `b` is faster.
    fn bootstrap_ci(a: &[f64], b: &[f64], resamples: usize) -> (f64, f64) {
        let n = a.len();
        let mut deltas = Vec::with_capacity(resamples);
        // A fixed-seed xorshift: the CI has to be reproducible, and pulling in a
        // dev-dependency for randomness is not worth it.
        let mut seed: u64 = 0x2545_F491_4F6C_DD1D;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        for _ in 0..resamples {
            let mut ma: Vec<f64> = Vec::with_capacity(n);
            let mut mb: Vec<f64> = Vec::with_capacity(n);
            for _ in 0..n {
                let i = (next() as usize) % n;
                ma.push(a[i]);
                mb.push(b[i]);
            }
            deltas.push(median(&mut mb) - median(&mut ma));
        }
        deltas.sort_by(|x, y| x.partial_cmp(y).unwrap());
        (percentile(&deltas, 0.025), percentile(&deltas, 0.975))
    }

    /// Run two de-padders, `iters` times each, alternating which goes first on
    /// every batch so a warm-up or a clock ramp cannot be charged to whichever
    /// variant happens to run first. Returns one median per batch per variant.
    ///
    /// The variants are closures over the buffer rather than arguments, so each
    /// one reads the same mapped memory and the harness does not have to carry
    /// the shape around.
    fn ab_depad(
        a: &dyn Fn() -> Vec<u8>,
        b: &dyn Fn() -> Vec<u8>,
        batches: usize,
        iters: usize,
    ) -> (Vec<f64>, Vec<f64>) {
        let run = |f: &dyn Fn() -> Vec<u8>| -> f64 {
            let mut samples = Vec::with_capacity(iters);
            for _ in 0..iters {
                let start = Instant::now();
                let out = f();
                samples.push(start.elapsed().as_secs_f64() * 1e6);
                std::hint::black_box(&out);
            }
            median(&mut samples)
        };

        // Warm-up batches, discarded: the first touch faults the pages in.
        run(a);
        run(b);

        let (mut a_meds, mut b_meds) = (Vec::with_capacity(batches), Vec::with_capacity(batches));
        for batch in 0..batches {
            if batch.is_multiple_of(2) {
                a_meds.push(run(a));
                b_meds.push(run(b));
            } else {
                b_meds.push(run(b));
                a_meds.push(run(a));
            }
        }
        (a_meds, b_meds)
    }

    fn report(label: &str, a: &[f64], b: &[f64], a_name: &str, b_name: &str, unit: &str) {
        let (lo, hi) = bootstrap_ci(a, b, 10_000);
        let ma = median(&mut a.to_vec());
        let mb = median(&mut b.to_vec());
        let spread = |v: &[f64]| {
            let mut s = v.to_vec();
            s.sort_by(|x, y| x.partial_cmp(y).unwrap());
            format!(
                "{:.0}..{:.0} (p25 {:.0}, p75 {:.0})",
                s[0],
                s[s.len() - 1],
                percentile(&s, 0.25),
                percentile(&s, 0.75)
            )
        };
        println!(
            "{label}\n  {a_name}: median {ma:.3} {unit}  spread {}\n  {b_name}: median {mb:.3} {unit}  spread {}\n  delta: {:+.1}% ({:+.3} {unit})  95% CI [{:+.3}, {:+.3}] {unit}",
            spread(a),
            spread(b),
            (mb - ma) / ma * 100.0,
            mb - ma,
            lo,
            hi,
        );
    }

    #[test]
    #[ignore = "measurement harness; run: cargo test --release -- --ignored --nocapture measure_"]
    fn measure_depad_against_the_row_loop_at_1080p() {
        let state = gpu::initialize_state().expect("a GPU adapter must be available");
        let (buffer, stride) = mapped_readback(&state.device, &state.queue, 1920, 1080);
        assert_eq!(stride, 1920 * 4, "1080p is the aligned case the fast path is for");

        let frame_len = 1920 * 4 * 1080;
        let slice = buffer.slice(..);
        let mapped = slice.get_mapped_range().expect("readback buffer is mapped");
        let walk = || -> Vec<u8> { row_loop_depad(&mapped, 1920, 1080, stride) };
        let fast = || -> Vec<u8> { mapped[..frame_len].to_vec() };

        let (a, b) = ab_depad(&walk, &fast, 12, 30);
        report("depad 1920x1080 (aligned)", &a, &b, "row walk (before)", "stride fast path (after)", "us");

        // Diagnostic only: what is left once the per-row walk is gone. A reused
        // destination is NOT shippable -- the frame's ownership goes to JS, so
        // the buffer cannot come back -- but it is the only way to tell how much
        // of the remainder is the 8.3 MB allocation rather than the copy.
        let reuse = std::cell::RefCell::new(Vec::<u8>::new());
        let reused = || -> Vec<u8> {
            let mut reuse = reuse.borrow_mut();
            reuse.clear();
            reuse.extend_from_slice(&mapped[..frame_len]);
            std::hint::black_box(&reuse[0]);
            Vec::new()
        };
        let (c, d) = ab_depad(&fast, &reused, 12, 30);
        report("depad 1920x1080 (aligned)", &c, &d, "stride fast path (after)", "into a reused Vec (not shippable)", "us");
        drop(reuse);
        drop(mapped);
        buffer.unmap();
    }

    #[test]
    #[ignore = "measurement harness; run: cargo test --release -- --ignored --nocapture measure_"]
    fn measure_whole_frames_at_1080p() {
        let state = gpu::initialize_state().expect("a GPU adapter must be available");
        for layer_count in [1usize, 6] {
            let layers: Vec<GpuLayer<'static>> = (0..layer_count)
                .map(|i| GpuLayer {
                    rgba_data: Cow::Owned(vec![(i as u8 % 251).wrapping_add(1); 1280 * 720 * 4]),
                    width: 1280,
                    height: 720,
                    x: 0.0,
                    y: 0.0,
                    opacity: 1.0,
                    rotation_deg: 0.0,
                    scale_x: 1.0,
                    scale_y: 1.0,
                    anchor_x: 0.0,
                    anchor_y: 0.0,
                    blend_mode: 0,
                    wipe_mode: 0,
                    wipe_progress: 1.0,
                    wipe_softness: 0.0,
                })
                .collect();
            // Warm-up, then per-batch medians.
            for _ in 0..10 {
                state
                    .pipeline
                    .composite(&state.device, &state.queue, &layers, 1920, 1080)
                    .unwrap();
            }
            let mut meds = Vec::new();
            for _ in 0..12 {
                let mut samples = Vec::with_capacity(30);
                for _ in 0..30 {
                    let start = Instant::now();
                    let frame = state
                        .pipeline
                        .composite(&state.device, &state.queue, &layers, 1920, 1080)
                        .unwrap();
                    samples.push(start.elapsed().as_secs_f64() * 1e3);
                    std::hint::black_box(&frame);
                }
                meds.push(median(&mut samples));
            }
            let mut sorted = meds.clone();
            sorted.sort_by(|a, b| a.partial_cmp(b).unwrap());
            println!(
                "whole frame 1920x1080, {layer_count} layer(s): median {:.3} ms  p25 {:.3}  p75 {:.3}  min {:.3}  max {:.3}",
                median(&mut meds.clone()),
                percentile(&sorted, 0.25),
                percentile(&sorted, 0.75),
                sorted[0],
                sorted[sorted.len() - 1],
            );
        }
    }

    /// A layer with every field spelled out once, so the ping-pong parity
    /// scenes below only name the field they are actually varying.
    fn test_layer(width: u32, height: u32, data: Vec<u8>) -> GpuLayer<'static> {
        GpuLayer {
            rgba_data: Cow::Owned(data),
            width,
            height,
            x: 0.0,
            y: 0.0,
            opacity: 1.0,
            rotation_deg: 0.0,
            scale_x: 1.0,
            scale_y: 1.0,
            anchor_x: 0.0,
            anchor_y: 0.0,
            blend_mode: 0,
            wipe_mode: 0,
            wipe_progress: 1.0,
            wipe_softness: 0.0,
        }
    }

    /// Every channel a different ramp, alpha included: a shared texel is only
    /// provable against data where a wrong channel or a wrong tap changes the
    /// byte.
    fn gradient(width: u32, height: u32) -> Vec<u8> {
        let mut data = Vec::with_capacity((width * height * 4) as usize);
        for y in 0..height {
            for x in 0..width {
                data.extend_from_slice(&[
                    (x * 37 % 256) as u8,
                    (y * 53 % 256) as u8,
                    ((x + y) * 29 % 256) as u8,
                    ((x * 7 + y * 11 + 40) % 256) as u8,
                ]);
            }
        }
        data
    }

    /// Pixels (not bytes) where the two frames differ, and the largest channel
    /// delta. Edge coverage disagreements are a handful of pixels; a wrong
    /// backdrop or blend order is the whole quad.
    fn frame_diff(a: &[u8], b: &[u8]) -> (usize, u8) {
        assert_eq!(a.len(), b.len());
        let mut pixels = 0;
        let mut worst = 0u8;
        for (pa, pb) in a.chunks_exact(4).zip(b.chunks_exact(4)) {
            let delta = pa
                .iter()
                .zip(pb)
                .map(|(x, y)| x.abs_diff(*y))
                .max()
                .unwrap_or(0);
            if delta > 0 {
                pixels += 1;
                worst = worst.max(delta);
            }
        }
        (pixels, worst)
    }

    /// The GPU composite against the CPU fallback it must mirror.
    ///
    /// The scenes cover what the two implementations could disagree on: the
    /// half-open quad edge (rotated, scaled and anchored gradient layers),
    /// clipping (off-canvas layers), masked alpha (wipes), and the blend-mode
    /// arithmetic itself (the full mode table over a shared backdrop).
    ///
    /// Axis-aligned quads are asserted byte-for-byte. Rotated or fractional
    /// ones are not: the GPU rasterizes the quad while the fallback tests the
    /// inverse-mapped uv, so a pixel centre sitting on the edge can fall on
    /// either side of it in the two, which is a 1-LSB difference at the
    /// boundary and never a different picture.
    #[test]
    #[ignore = "needs a real GPU adapter; run: cargo test -- --ignored"]
    fn the_gpu_composite_agrees_with_the_cpu_fallback() {
        let state = gpu::initialize_state().expect("a GPU adapter must be available for this test");

        // name, layers, canvas, and whether the GPU is expected to agree with
        // the CPU fallback exactly (axis-aligned quads) or only up to
        // edge-pixel rounding (rotated or fractional ones).
        let mut scenes: Vec<(String, Vec<GpuLayer<'static>>, u32, u32, bool)> = Vec::new();
        let solid = |rgba: [u8; 4], count: usize| -> Vec<u8> { rgba.repeat(count) };

        for mode in 0..=11u32 {
            let mut top = test_layer(2, 1, solid([128, 200, 90, 255], 2));
            top.blend_mode = mode;
            scenes.push((
                format!("blend mode {mode} over an opaque backdrop"),
                vec![test_layer(2, 1, solid([90, 128, 200, 255], 2)), top],
                2,
                1,
                true,
            ));
        }

        let mut rotated = test_layer(40, 30, gradient(40, 30));
        (rotated.x, rotated.y) = (5.3, 7.7);
        rotated.rotation_deg = 13.0;
        (rotated.scale_x, rotated.scale_y) = (0.9, 0.8);
        (rotated.anchor_x, rotated.anchor_y) = (0.3, 0.6);
        rotated.opacity = 0.8;
        rotated.blend_mode = 1;
        scenes.push((
            "rotated, scaled, anchored translucent gradient".to_string(),
            vec![
                test_layer(64, 48, solid([30, 60, 90, 200], 64 * 48)),
                rotated,
            ],
            64,
            48,
            false,
        ));

        let mut wiped = test_layer(64, 48, gradient(64, 48));
        (wiped.wipe_mode, wiped.wipe_progress, wiped.wipe_softness) = (1, 0.4, 0.05);
        scenes.push(("wiped layer".to_string(), vec![wiped], 64, 48, false));

        let mut off_canvas = test_layer(30, 30, gradient(30, 30));
        (off_canvas.x, off_canvas.y) = (-10.0, -5.0);
        scenes.push((
            "layer clipped by the canvas corner".to_string(),
            vec![off_canvas],
            64,
            48,
            true,
        ));

        let mut small = test_layer(9, 7, gradient(9, 7));
        (small.x, small.y) = (20.5, 11.5);
        small.blend_mode = 2;
        small.opacity = 0.5;
        scenes.push((
            "small translucent screen layer".to_string(),
            vec![
                test_layer(64, 48, solid([200, 10, 60, 255], 64 * 48)),
                small,
            ],
            64,
            48,
            false,
        ));

        // Three small layers with disjoint boxes, so the third drawn pass
        // reuses a target whose previous contents only survive outside its
        // scissor -- exactly the invariant the scissor rests on. The two
        // skipped layers between draws must not disturb the target rotation.
        let mut first = test_layer(8, 6, gradient(8, 6));
        (first.x, first.y) = (2.0, 3.0);
        first.blend_mode = 1;
        let mut third = test_layer(7, 9, gradient(7, 9));
        (third.x, third.y) = (40.0, 30.0);
        third.opacity = 0.7;
        third.blend_mode = 2;
        let mut fifth = test_layer(6, 6, gradient(6, 6));
        (fifth.x, fifth.y) = (20.0, 5.0);
        fifth.blend_mode = 10;
        let skipped = || {
            let mut layer = test_layer(5, 5, gradient(5, 5));
            layer.opacity = 0.0;
            layer
        };
        scenes.push((
            "three separated small layers with skipped layers between draws".to_string(),
            vec![first, skipped(), third, skipped(), fifth],
            64,
            48,
            false,
        ));


        for (name, layers, width, height, exact) in &scenes {
            let gpu = state
                .pipeline
                .composite(&state.device, &state.queue, layers, *width, *height)
                .expect("gpu composite");
            let cpu = crate::cpu_composite_from_buffers(layers, *width, *height).unwrap();

            let (pixels, worst) = frame_diff(&gpu, &cpu);
            println!("{name}: gpu-vs-cpu {pixels} px (worst {worst})");
            assert!(
                worst <= 1,
                "{name}: gpu differs from cpu by more than 1 LSB ({pixels} px, worst {worst})"
            );
            if *exact {
                assert_eq!(gpu, cpu, "{name}");
            }
        }
    }

    #[test]
    fn an_untransformed_layer_is_bounded_by_its_own_rect() {
        let m = geometry::affine_transform(0.0, 0.0, 1280.0, 720.0, 0.0, 1.0, 1.0, 0.0, 0.0);
        assert_eq!(
            layer_screen_bounds(&m, 1280.0, 720.0, 1920, 1080),
            Some((0, 0, 1280, 720))
        );
    }

    #[test]
    fn a_translated_layer_moves_its_box() {
        let m = geometry::affine_transform(100.0, 50.0, 200.0, 100.0, 0.0, 1.0, 1.0, 0.0, 0.0);
        assert_eq!(
            layer_screen_bounds(&m, 200.0, 100.0, 1920, 1080),
            Some((100, 50, 200, 100))
        );
    }

    #[test]
    fn a_box_is_clipped_to_the_canvas() {
        let m = geometry::affine_transform(-50.0, -20.0, 100.0, 100.0, 0.0, 1.0, 1.0, 0.0, 0.0);
        assert_eq!(
            layer_screen_bounds(&m, 100.0, 100.0, 1920, 1080),
            Some((0, 0, 50, 80))
        );
    }

    #[test]
    fn a_layer_entirely_outside_the_canvas_has_no_box() {
        let m = geometry::affine_transform(-500.0, 0.0, 100.0, 100.0, 0.0, 1.0, 1.0, 0.0, 0.0);
        assert_eq!(layer_screen_bounds(&m, 100.0, 100.0, 1920, 1080), None);
    }

    #[test]
    fn a_rotated_layer_is_bounded_by_its_corners() {
        // 100x100 rotated 45 degrees about its origin: the box grows to the
        // diagonal's extent, not the square's.
        let m = geometry::affine_transform(500.0, 500.0, 100.0, 100.0, 45.0, 1.0, 1.0, 0.0, 0.0);
        let (x, y, w, h) = layer_screen_bounds(&m, 100.0, 100.0, 1920, 1080).unwrap();
        // The far corner lands at 500 +/- 70.71, so the box is 142 px wide.
        assert_eq!(x, 429);
        assert_eq!(y, 500);
        assert_eq!(w, 142);
        assert_eq!(h, 142);
    }

    #[test]
    fn a_non_finite_transform_falls_back_to_the_whole_canvas() {
        let m = geometry::affine_transform(0.0, 0.0, 100.0, 100.0, 0.0, f32::NAN, 1.0, 0.0, 0.0);
        assert_eq!(
            layer_screen_bounds(&m, 100.0, 100.0, 1920, 1080),
            Some((0, 0, 1920, 1080))
        );
    }
}
