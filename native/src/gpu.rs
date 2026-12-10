//! GPU device initialization using wgpu.
//! Prefers D3D12 on Windows, falls back to Vulkan.
//!
//! The device, its queue and the render pipeline that needs it are one unit in
//! a *resettable* slot rather than a `OnceLock`. A `OnceLock` cannot be
//! cleared, so a device that wgpu loses once — a TDR, a driver reset, device
//! removal — is retained for the rest of the process, and the first
//! `compositeFrameGpu` after that would fail forever with no way back. The slot
//! is the thing that makes recovery possible; the two callbacks below are what
//! tell us recovery is needed.

use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, RwLockReadGuard, RwLockWriteGuard};
use wgpu::{Adapter, Device, Queue};

use crate::pipeline::CompositorPipeline;

/// Stable prefix on every lost-device failure the addon reports.
///
/// This string is the whole cross-language contract for device loss. The addon
/// cannot push an event into the renderer, and the caller has to be able to
/// tell "recoverable, retry the next frame" from "this build has no GPU, stop
/// asking" without parsing prose. `preview-compositor.ts` matches on it, so
/// changing it is a breaking change to that module.
pub const DEVICE_LOST_MARKER: &str = "PALMIER_GPU_DEVICE_LOST";

pub struct GpuState {
    pub device: Device,
    pub queue: Queue,
    /// Owned with the device, not beside it. A pipeline is bound to the device
    /// that compiled it, so a fresh device and a fresh pipeline have to be
    /// published as one or the first frame after recovery uses a pipeline with
    /// no device behind it.
    pub pipeline: CompositorPipeline,
    /// The generation `watch_for_loss` bumped for this device. Carried so a
    /// composite can classify a failure against the device it actually used,
    /// even if a recovery has since installed a successor (see
    /// `is_lost_for`).
    pub generation: u64,
    pub adapter_name: String,
    pub backend: String,
}

/// The device to composite this frame with, or the reason there isn't one.
pub enum Composite {
    /// A live device and the pipeline built on it.
    Ready(Arc<GpuState>),
    /// No device has ever been created, or none is available. The caller falls
    /// back to the CPU compositor, which is what a machine with no usable GPU
    /// has always done, and what `--mcp-server` mode always does because it
    /// never calls `gpuInit()`.
    Absent,
    /// A device existed and was lost. Carries the driver's own words, because
    /// "Unknown" versus "the adapter disappeared" is the difference between
    /// worth retrying and worth telling the user about.
    Lost(String),
}

/// The live device, shared so a pipeline is never split from its device.
static GPU_STATE: RwLock<Option<Arc<GpuState>>> = RwLock::new(None);

/// Set from wgpu's device-lost callback and, for internal errors, from its
/// uncaptured-error handler.
static DEVICE_LOST: AtomicBool = AtomicBool::new(false);

/// Why the device was lost, first report wins.
static DEVICE_LOST_REASON: Mutex<Option<String>> = Mutex::new(None);

/// Bumped for every device created. Both wgpu callbacks carry the generation
/// of the device they were installed on, so a late callback from a device that
/// has already been replaced cannot mark its healthy successor as lost.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// Whether the single automatic rebuild allowed after a loss has been spent.
static RECOVERY_SPENT: AtomicBool = AtomicBool::new(false);

/// Serializes device creation: the check → create → watch → install sequence
/// in `initialize_state` runs under this one lock.
///
/// Without it, two pool workers could both enter recovery: A creates a
/// device (its `watch_for_loss` resets `RECOVERY_SPENT` and bumps
/// `GENERATION`), then B — seeing the flag reset — creates a second device
/// and bumps `GENERATION` again, while `get_or_insert` keeps A's device
/// installed. The installed device's callbacks would then carry a stale
/// generation and their loss reports would be discarded, leaving a dead
/// device marked healthy forever. Holding the lock across creation makes
/// `GENERATION` always belong to the device that wins installation.
static INIT_LOCK: Mutex<()> = Mutex::new(());

/// Every generation reported lost, kept so `is_lost_for` can answer for a
/// readback still pending on an older device after a recovery cleared the
/// global flag for its successor — and after that successor has itself
/// been lost and replaced. A single "latest lost" slot is not enough: the
/// second loss would overwrite the first, and the older readback would
/// then misreport as a plain timeout (which the JS side latches as a
/// permanent failure). Entries older than the last 128 generations are
/// pruned when a device installs; a live readback settles within its
/// bounded wait, so none can still be pending 128 loss/recovery cycles on.
static LOST_GENERATIONS: std::sync::LazyLock<Mutex<std::collections::HashSet<u64>>> =
    std::sync::LazyLock::new(|| Mutex::new(std::collections::HashSet::new()));

/// Initialize the GPU, or re-initialize it if the current device was lost.
///
/// Idempotent while the device is healthy: subsequent calls return cached info.
pub fn initialize() -> std::result::Result<String, String> {
    let state = initialize_state()?;
    Ok(adapter_json(&state.adapter_name, &state.backend))
}

/// `initialize`, but handing back the device itself. The napi entry point only
/// wants the adapter string; a test (or anything that composites directly) wants
/// the device and the pipeline built on it.
pub fn initialize_state() -> std::result::Result<Arc<GpuState>, String> {
    // Held across check + create + install so exactly one thread builds a
    // device per loss episode and `GENERATION` can never describe a device
    // that lost installation (see INIT_LOCK). The healthy fast path is
    // unaffected in spirit: a concurrent caller waits for the in-flight
    // build, then returns the device it installed.
    let _guard = lock(&INIT_LOCK);
    if let Some(state) = get_state() {
        return Ok(state);
    }
    let fresh = Arc::new(create_gpu_state()?);
    let mut slot = write_slot();
    Ok(slot.get_or_insert(fresh).clone())
}

/// The live device, or None when there is none or the one we had was lost.
///
/// `None` is the signal the CPU fallback already keys on, so a lost device
/// degrades to the CPU compositor until `initialize` builds a new one.
pub fn get_state() -> Option<Arc<GpuState>> {
    if is_lost() {
        // Drop the dead device *and* its pipeline here, not lazily: they are
        // one allocation's worth of GPU objects and nobody else can.
        drop(write_slot().take());
        return None;
    }
    read_slot().clone()
}

/// The device a frame should composite on, rebuilding it once if the last one
/// was lost.
///
/// One rebuild attempt, not one per frame: `request_adapter` plus
/// `request_device` is a multi-millisecond D3D12 call, and a GPU that is gone
/// for good would otherwise pay it on every frame to reach the same answer.
/// After that one attempt the loss keeps being reported until `initialize()`
/// runs again, which is what the renderer's `gpuInit()` does — so a user who
/// restarts the driver gets the compositor back.
pub fn state_for_composite() -> Composite {
    if !is_lost() {
        return match get_state() {
            Some(state) => Composite::Ready(state),
            None => Composite::Absent,
        };
    }

    let reason = lost_reason().unwrap_or_else(|| "no reason reported".to_string());
    if !RECOVERY_SPENT.swap(true, Ordering::AcqRel) && initialize().is_ok() {
        if let Some(state) = get_state() {
            return Composite::Ready(state);
        }
    }
    Composite::Lost(reason)
}

/// Whether the current device has been lost. Checked, not blocked on: a thread
/// that read this a moment before the loss is still holding a valid handle to
/// a device that is about to stop answering, so the failure it reports is the
/// one that triggers recovery on the *next* frame.
pub fn is_lost() -> bool {
    DEVICE_LOST.load(Ordering::Acquire)
}

/// Whether one specific device generation was lost — the classification a
/// composite must use for its own result.
///
/// The global `is_lost()` answers for the *current* device, and recovery
/// clears it the moment a successor is installed (`watch_for_loss`). An
/// older task still settling a readback on the lost device would then read
/// `false` and misreport its failure as an unmarked timeout — which the JS
/// side treats as a permanent addon failure and latches for the session,
/// even though recovery already succeeded. `LOST_GENERATIONS` survives
/// that reset, so `is_lost_for(used_generation)` still answers true for the
/// task that was actually on the lost device.
pub fn is_lost_for(generation: u64) -> bool {
    generation_was_lost(&lock(&LOST_GENERATIONS), generation)
}

/// Pure core of `is_lost_for`, split so the classification is testable
/// without a device or by mutating the process-wide loss statics. Generation
/// 0 is never a real device (generations start at 1), so it is never
/// "lost" even before any loss has been recorded.
fn generation_was_lost(lost: &std::collections::HashSet<u64>, generation: u64) -> bool {
    generation != 0 && lost.contains(&generation)
}

/// What the driver said about the loss, if it said anything.
pub fn lost_reason() -> Option<String> {
    lock(&DEVICE_LOST_REASON).clone()
}

/// The failure to report for a lost device: a stable marker the JS side can
/// branch on, then the driver's own words.
pub fn device_lost_message(reason: &str) -> String {
    format!("{DEVICE_LOST_MARKER}: {reason}")
}

fn create_gpu_state() -> std::result::Result<GpuState, String> {
    let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
        backends: wgpu::Backends::DX12 | wgpu::Backends::VULKAN,
        ..Default::default()
    });

    let adapter: Adapter = pollster::block_on(instance.request_adapter(&wgpu::RequestAdapterOptions {
        power_preference: wgpu::PowerPreference::HighPerformance,
        compatible_surface: None,
        force_fallback_adapter: false,
    }))
    .ok_or_else(|| "No suitable GPU adapter found".to_string())?;

    let info = adapter.get_info();
    let adapter_name = info.name.clone();
    let backend = format!("{:?}", info.backend);

    let (device, queue) = pollster::block_on(adapter.request_device(
        &wgpu::DeviceDescriptor {
            label: Some("palmier-compositor"),
            required_features: wgpu::Features::empty(),
            required_limits: wgpu::Limits::default(),
            ..Default::default()
        },
        None,
    ))
    .map_err(|e| format!("Device request failed: {e}"))?;

    // Before the pipeline: a device can be lost between here and the first
    // frame, and watching costs nothing.
    let generation = watch_for_loss(&device);
    let pipeline = CompositorPipeline::new(&device, generation);

    Ok(GpuState {
        device,
        queue,
        pipeline,
        generation,
        adapter_name,
        backend,
    })
}

/// Install the two handlers that turn "the GPU went away" from a process abort
/// into a reportable, recoverable state.
///
/// Both are needed, and the second is not optional:
///
/// - `set_device_lost_callback` is the first-class signal. wgpu fires it for a
///   TDR, a driver reset and device removal.
/// - `on_uncaptured_error` is not optional *at all*. With no handler installed
///   wgpu's default is to **panic** on any error
///   (`backend/wgpu_core.rs::default_error_handler`), and a panic unwinding out
///   of a napi callback aborts the host process rather than raising a
///   catchable error — the same trap `validate_canvas` in `lib.rs` documents.
///   Installing it is what makes "the driver returned an error" a value this
///   process can report instead of a `0xC0000409` crash dialog.
fn watch_for_loss(device: &wgpu::Device) -> u64 {
    let generation = GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
    DEVICE_LOST.store(false, Ordering::Release);
    *lock(&DEVICE_LOST_REASON) = None;
    RECOVERY_SPENT.store(false, Ordering::Release);
    // Bound the lost-generation record (see its declaration): generations
    // more than 128 installs behind this one can have no readback pending.
    lock(&LOST_GENERATIONS).retain(|g| *g >= generation.saturating_sub(128));

    device.set_device_lost_callback(move |reason, message| {
        record_loss(generation, format!("device lost ({reason:?}): {message}"));
    });

    device.on_uncaptured_error(Box::new(move |err| {
        // Only an internal error means the device itself is gone; validation
        // and out-of-memory are this caller's bugs and are reported per call.
        if let wgpu::Error::Internal { description, .. } = &err {
            record_loss(generation, format!("uncaptured GPU error: {description}"));
        }
        log::error!("[gpu] uncaptured wgpu error: {err}");
    }));
    generation
}

/// Mark the current device lost, unless the callback came from one that has
/// already been replaced.
fn record_loss(callback_generation: u64, message: String) {
    if GENERATION.load(Ordering::Acquire) != callback_generation {
        return;
    }
    log::error!("[gpu] {message}");
    let mut reason = lock(&DEVICE_LOST_REASON);
    if reason.is_none() {
        *reason = Some(message);
    }
    // Recorded before the flag, for the same reason the reason is: a reader
    // that sees `DEVICE_LOST` also sees which generation was lost.
    lock(&LOST_GENERATIONS).insert(callback_generation);
    // Released last, so a reader that sees the flag also sees the reason.
    DEVICE_LOST.store(true, Ordering::Release);
}

fn adapter_json(adapter_name: &str, backend: &str) -> String {
    format!(r#"{{"adapter":"{adapter_name}","backend":"{backend}"}}"#)
}

// A poisoned lock here means a panic unwound while the device slot was held.
// Losing the cached device is recoverable by definition — that is what this
// module is for — so recover the contents rather than propagating the poison
// into every future frame.
fn read_slot() -> RwLockReadGuard<'static, Option<Arc<GpuState>>> {
    GPU_STATE.read().unwrap_or_else(|e| e.into_inner())
}

fn write_slot() -> RwLockWriteGuard<'static, Option<Arc<GpuState>>> {
    GPU_STATE.write().unwrap_or_else(|e| e.into_inner())
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The JS side greps for this string to tell a lost device from a build
    /// with no GPU, so its shape is a contract, not a formatting choice.
    #[test]
    fn the_device_lost_message_leads_with_the_marker_and_keeps_the_reason() {
        let message = device_lost_message("device lost (Unknown): DXGI_ERROR_DEVICE_RESET");

        assert!(
            message.starts_with(DEVICE_LOST_MARKER),
            "the marker has to be findable without parsing prose: {message}"
        );
        assert!(message.contains("DXGI_ERROR_DEVICE_RESET"), "{message}");
    }

    /// No device yet is the state `--mcp-server` mode and every CI machine are
    /// in, and it has to stay a silent CPU-fallback rather than an error: the
    /// preview was never the GPU's to begin with.
    #[test]
    fn a_process_that_never_built_a_device_is_absent_rather_than_lost() {
        // Deterministic: the ignored device tests are the only thing that can
        // ever create a device, and `cargo test` does not run them.
        assert!(matches!(state_for_composite(), Composite::Absent));
    }

    /// Device-free as a run: these statics are only written by a real device's
    /// callbacks, so on a machine with no GPU both are trivially consistent.
    /// The point is that "not lost" and "no reason" agree, because
    /// `state_for_composite` reads them in that order.
    #[test]
    fn a_healthy_process_reports_neither_a_loss_nor_a_reason() {
        assert!(!is_lost());
        assert_eq!(lost_reason(), None);
    }

    #[test]
    fn the_adapter_json_keeps_the_shape_the_main_process_parses() {
        // system.ts `JSON.parse`s this into `{ adapter, backend }`.
        let json = adapter_json("Test Adapter", "Dx12");
        let parsed: serde_json::Value = serde_json::from_str(&json).unwrap();

        assert_eq!(parsed["adapter"], "Test Adapter");
        assert_eq!(parsed["backend"], "Dx12");
    }

    /// The classification a composite uses for its own failure: only the
    /// generation it ran on counts. A recovery clears the global flag and
    /// moves `GENERATION` on; the older task must still see its device as
    /// lost, while the successor generation must not inherit that verdict.
    #[test]
    fn generation_classification_ties_loss_to_the_device_that_was_used() {
        let lost: std::collections::HashSet<u64> = [7].into_iter().collect();
        assert!(generation_was_lost(&lost, 7), "the lost generation itself");
        assert!(
            !generation_was_lost(&lost, 8),
            "the recovered successor is healthy"
        );
        assert!(
            !generation_was_lost(&lost, 6),
            "an older generation is not this loss"
        );
        assert!(
            !generation_was_lost(&lost, 0),
            "generation 0 is never a real device"
        );
        assert!(
            !generation_was_lost(&std::collections::HashSet::new(), 1),
            "no loss recorded yet"
        );
    }

    /// Two losses in a row (the delta-review scenario): generation 7 is
    /// lost, 8 is installed over it and then lost too, while a readback on
    /// 7 is still pending. A single "latest lost" slot would forget 7 and
    /// the pending readback would misreport as a timeout; the set keeps
    /// both generations classified as lost.
    #[test]
    fn every_lost_generation_stays_classified_not_just_the_latest() {
        let lost: std::collections::HashSet<u64> = [7, 8].into_iter().collect();
        assert!(generation_was_lost(&lost, 7), "the older pending readback");
        assert!(generation_was_lost(&lost, 8), "the newer loss");
        assert!(
            !generation_was_lost(&lost, 9),
            "the next successor is healthy"
        );
    }

    /// `is_lost_for` reads the same record: a generation that was never
    /// installed (far beyond anything this process created) is not lost.
    /// Deliberately one-directional — recording a real loss here would race
    /// the healthy-process assertions above, which is exactly the shared-
    /// static hazard the pure helper exists to avoid.
    #[test]
    fn an_unknown_generation_is_not_reported_lost() {
        assert!(!is_lost_for(4_242_424));
        assert!(!is_lost_for(0));
    }

    /// Single-flight init: concurrent `initialize_state` calls (as now made
    /// by overlapping pool tasks after a loss) must install exactly one
    /// device, and every caller — winner or waiter — must observe that same
    /// device and its generation. Before the init lock, a loser could keep
    /// a device whose generation no longer matched `GENERATION`, so its
    /// loss callbacks were discarded and it stayed marked healthy.
    #[test]
    #[ignore = "needs a real GPU adapter; run: cargo test -- --ignored"]
    fn concurrent_initialize_installs_one_device_with_one_generation() {
        let handles: Vec<_> = (0..8)
            .map(|_| std::thread::spawn(|| initialize_state().expect("device init")))
            .collect();
        let states: Vec<Arc<GpuState>> = handles.into_iter().map(|h| h.join().unwrap()).collect();

        let first = &states[0];
        for other in &states[1..] {
            assert!(
                Arc::ptr_eq(first, other),
                "every caller gets the installed device"
            );
            assert_eq!(first.generation, other.generation);
        }
        assert_eq!(first.generation, GENERATION.load(Ordering::Acquire));
        assert!(
            !is_lost_for(first.generation),
            "the installed device is the healthy one"
        );
    }
}
