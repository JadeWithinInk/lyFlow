use super::*;
use std::ptr::NonNull;

#[repr(C)]
pub(crate) struct FrameOpaque {
    _private: [u8; 0],
}
#[repr(C)]
struct SessionOpaque {
    _private: [u8; 0],
}
type Capture = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    *mut *mut FrameOpaque,
) -> *mut c_char;
type Load = unsafe extern "C" fn(*const c_char, u64, *mut *mut FrameOpaque) -> *mut c_char;
type Save = unsafe extern "C" fn(*mut FrameOpaque, *const c_char, i32) -> *mut c_char;
type CancelCb = unsafe extern "C" fn(*mut c_void) -> i32;
type LoadEx = unsafe extern "C" fn(
    *const c_char,
    u64,
    Option<CancelCb>,
    *mut c_void,
    *mut *mut FrameOpaque,
) -> *mut c_char;
type SaveEx = unsafe extern "C" fn(
    *mut FrameOpaque,
    *const c_char,
    i32,
    Option<CancelCb>,
    *mut c_void,
) -> *mut c_char;
type PushEx = unsafe extern "C" fn(
    *mut SessionOpaque,
    *mut FrameOpaque,
    i32,
    Option<CancelCb>,
    *mut c_void,
) -> *mut c_char;
type CancelCheck<'a> = &'a (dyn Fn() -> bool + Sync);
unsafe extern "C" fn cancelled(user: *mut c_void) -> i32 {
    // SAFETY: user 是调用方栈上 `CancelCheck` 的地址，core 只在那次调用返回前回调。
    let check = unsafe { &*(user as *const CancelCheck<'_>) };
    i32::from(std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| check())).unwrap_or(true))
}
type Metadata = unsafe extern "C" fn(*mut FrameOpaque) -> *mut c_char;
type RunId = unsafe extern "C" fn(*mut FrameOpaque) -> *const c_char;
type Free = unsafe extern "C" fn(*mut FrameOpaque);
pub(crate) type Start = unsafe extern "C" fn(
    *const c_char,
    *const RunOptionsRaw,
    *mut FrameOpaque,
    *const c_char,
    Option<EventCb>,
    *mut c_void,
) -> *mut RunOpaque;
type Create = unsafe extern "C" fn(*const c_char, *mut *mut SessionOpaque) -> *mut c_char;
type Push = unsafe extern "C" fn(*mut SessionOpaque, *mut FrameOpaque, i32) -> *mut c_char;
type Front = unsafe extern "C" fn(*mut SessionOpaque, i32, *mut *mut FrameOpaque) -> *mut c_char;
type SessionJson = unsafe extern "C" fn(*mut SessionOpaque) -> *mut c_char;
type SessionFree = unsafe extern "C" fn(*mut SessionOpaque);
type Bindings = unsafe extern "C" fn(*const c_char) -> *mut c_char;
type EffectiveInputs = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    *const RunInputRaw,
    usize,
    *const RunImageInputRaw,
    usize,
) -> *mut c_char;

pub(crate) struct Functions {
    capture: Capture,
    load: Load,
    save: Save,
    load_ex: LoadEx,
    save_ex: SaveEx,
    push_ex: PushEx,
    metadata: Metadata,
    run_id: RunId,
    free: Free,
    pub(crate) run_start: Start,
    create: Create,
    push: Push,
    front: Front,
    reset: SessionJson,
    info: SessionJson,
    session_free: SessionFree,
    capabilities: FnJson,
    bindings: Bindings,
    effective_inputs: EffectiveInputs,
}

impl Functions {
    pub(crate) fn load(lib: &Library) -> Result<Self, CoreError> {
        // SAFETY: 每个字段的函数指针类型与 c_api.h 中同名导出的签名一致。
        unsafe {
            Ok(Self {
                capture: symbol(lib, "lyflow_frame_capture")?,
                load: symbol(lib, "lyflow_frame_load")?,
                save: symbol(lib, "lyflow_frame_save")?,
                load_ex: symbol(lib, "lyflow_frame_load_ex")?,
                save_ex: symbol(lib, "lyflow_frame_save_ex")?,
                push_ex: symbol(lib, "lyflow_session_push_ex")?,
                metadata: symbol(lib, "lyflow_frame_metadata")?,
                run_id: symbol(lib, "lyflow_frame_run_id")?,
                free: symbol(lib, "lyflow_frame_free")?,
                run_start: symbol(lib, "lyflow_run_start_frame")?,
                create: symbol(lib, "lyflow_session_create")?,
                push: symbol(lib, "lyflow_session_push")?,
                front: symbol(lib, "lyflow_session_front")?,
                reset: symbol(lib, "lyflow_session_reset")?,
                info: symbol(lib, "lyflow_session_info")?,
                session_free: symbol(lib, "lyflow_session_free")?,
                capabilities: symbol(lib, "lyflow_runtime_capabilities")?,
                bindings: symbol(lib, "lyflow_run_bindings")?,
                effective_inputs: symbol(lib, "lyflow_effective_params_inputs")?,
            })
        }
    }
}

struct FrameInner {
    raw: NonNull<FrameOpaque>,
    core: Arc<Core>,
    run_id: String,
    free: Free,
}
impl Drop for FrameInner {
    fn drop(&mut self) {
        unsafe { (self.free)(self.raw.as_ptr()) }
    }
}
// The core owns immutable frame payloads; native view access and reference ownership are synchronized.
unsafe impl Send for FrameInner {}
unsafe impl Sync for FrameInner {}

/// Immutable results with independent native ownership, including the loaded runtime library.
#[derive(Clone)]
pub struct Frame {
    inner: Arc<FrameInner>,
}
impl Frame {
    unsafe fn adopt(
        core: Arc<Core>,
        raw: *mut FrameOpaque,
        run_id: RunId,
        free: Free,
    ) -> Result<Self, CoreError> {
        let raw = NonNull::new(raw).ok_or(CoreError::NullReturn)?;
        // SAFETY: raw 是调用方刚从同一个 core 取得、尚未释放的帧，run_id 来自该 core 的符号表。
        let id = unsafe { run_id(raw.as_ptr()) };
        let result = if id.is_null() {
            Err(CoreError::NullReturn)
        } else {
            // SAFETY: 非空的 run id 是帧持有的 NUL 结尾字符串，帧在本函数内没有释放。
            unsafe { CStr::from_ptr(id) }
                .to_str()
                .map(str::to_owned)
                .map_err(CoreError::from)
        };
        match result {
            Ok(run_id) => Ok(Self {
                inner: Arc::new(FrameInner {
                    raw,
                    core,
                    run_id,
                    free,
                }),
            }),
            Err(e) => {
                // SAFETY: 帧还没交给 FrameInner，这里是它唯一的释放点。
                unsafe { free(raw.as_ptr()) };
                Err(e)
            }
        }
    }
    pub(crate) fn raw(&self) -> *mut FrameOpaque {
        self.inner.raw.as_ptr()
    }
    pub fn core(&self) -> &Arc<Core> {
        &self.inner.core
    }
    pub fn run_id(&self) -> &str {
        &self.inner.run_id
    }
    pub fn profile_input(&self, node: &str, port: &str) -> Result<ProfileInputHandle, CoreError> {
        self.core().capture_profile_input(self.run_id(), node, port)
    }
    pub fn profile(
        &self,
        node: &str,
        port: &str,
        offset: u32,
        count: u32,
    ) -> Result<ProfileView, CoreError> {
        self.core()
            .output_profile(self.run_id(), node, port, offset, count)
    }
    pub fn metadata(&self) -> Result<String, CoreError> {
        let call = self.core().frames.metadata;
        unsafe { self.core().take_owned(call(self.raw())) }
    }
    pub fn save(&self, path: &Path, overwrite: bool) -> Result<(), CoreError> {
        let call = self.core().frames.save;
        let path = path
            .to_str()
            .ok_or_else(|| CoreError::Operation("archive path must be UTF-8".into()))?;
        let path = CString::new(path)?;
        unsafe {
            self.core()
                .frame_status(call(self.raw(), path.as_ptr(), i32::from(overwrite)))
        }
    }
    pub fn save_cancellable(
        &self,
        path: &Path,
        overwrite: bool,
        check: CancelCheck<'_>,
    ) -> Result<(), CoreError> {
        let call = self.core().frames.save_ex;
        let path = CString::new(
            path.to_str()
                .ok_or_else(|| CoreError::Operation("archive path must be UTF-8".into()))?,
        )?;
        unsafe {
            self.core().frame_status(call(
                self.raw(),
                path.as_ptr(),
                i32::from(overwrite),
                Some(cancelled),
                &check as *const _ as *mut c_void,
            ))
        }
    }
}

struct SessionInner {
    raw: NonNull<SessionOpaque>,
    core: Arc<Core>,
    free: SessionFree,
}
impl Drop for SessionInner {
    fn drop(&mut self) {
        unsafe { (self.free)(self.raw.as_ptr()) }
    }
}
// Queue operations and frame retention are synchronized in the native session.
unsafe impl Send for SessionInner {}
unsafe impl Sync for SessionInner {}
#[derive(Clone)]
pub struct Session {
    inner: Arc<SessionInner>,
}
impl Session {
    pub fn push_cancellable(
        &self,
        frame: &Frame,
        reset: bool,
        check: CancelCheck<'_>,
    ) -> Result<String, CoreError> {
        if !Arc::ptr_eq(&self.inner.core, frame.core()) {
            return Err(CoreError::Operation(
                "frame belongs to a different Core".into(),
            ));
        }
        let call = self.inner.core.frames.push_ex;
        unsafe {
            self.inner.core.take_owned(call(
                self.inner.raw.as_ptr(),
                frame.raw(),
                i32::from(reset),
                Some(cancelled),
                &check as *const _ as *mut c_void,
            ))
        }
    }
    pub fn push(&self, frame: &Frame, reset: bool) -> Result<String, CoreError> {
        if !Arc::ptr_eq(&self.inner.core, frame.core()) {
            return Err(CoreError::Operation(
                "frame belongs to a different Core".into(),
            ));
        }
        let call = self.inner.core.frames.push;
        unsafe {
            self.inner
                .core
                .take_owned(call(self.inner.raw.as_ptr(), frame.raw(), i32::from(reset)))
        }
    }
    pub fn front(&self, remove: bool) -> Result<Option<Frame>, CoreError> {
        let core = &self.inner.core;
        let call = core.frames.front;
        let (id, free) = (core.frames.run_id, core.frames.free);
        let mut raw = std::ptr::null_mut();
        unsafe {
            core.frame_status(call(self.inner.raw.as_ptr(), i32::from(remove), &mut raw))?;
            if raw.is_null() {
                Ok(None)
            } else {
                Frame::adopt(Arc::clone(core), raw, id, free).map(Some)
            }
        }
    }
    pub fn reset(&self) -> Result<(), CoreError> {
        let call = self.inner.core.frames.reset;
        unsafe { self.inner.core.frame_status(call(self.inner.raw.as_ptr())) }
    }
    pub fn info(&self) -> Result<String, CoreError> {
        let call = self.inner.core.frames.info;
        unsafe { self.inner.core.take_owned(call(self.inner.raw.as_ptr())) }
    }
}

impl Core {
    pub fn effective_params_with_inputs(
        &self,
        graph_json: &str,
        base_dir: &str,
        params_json: Option<&str>,
        inputs: &[RunInput],
        images: &[RunImageInput],
    ) -> Result<String, CoreError> {
        let call = self.frames.effective_inputs;
        let graph = CString::new(graph_json)?;
        let base = CString::new(base_dir)?;
        let params = params_json.map(CString::new).transpose()?;
        let raw = RawInputs::new(inputs, images)?;
        unsafe {
            self.take_owned(call(
                graph.as_ptr(),
                base.as_ptr(),
                params.as_ref().map_or(std::ptr::null(), |p| p.as_ptr()),
                raw.clouds_ptr(),
                raw.cloud_count(),
                raw.images_ptr(),
                raw.image_count(),
            ))
        }
    }
    unsafe fn frame_status(&self, raw: *mut c_char) -> Result<(), CoreError> {
        // SAFETY: 调用方保证 raw 是本 core 刚返回、尚未释放的字符串或空指针。
        let text = unsafe { self.take_owned(raw) }?;
        if text.is_empty() {
            Ok(())
        } else {
            Err(CoreError::Operation(text))
        }
    }
    pub fn runtime_capabilities(&self) -> Result<String, CoreError> {
        let call = self.frames.capabilities;
        unsafe { self.take_owned(call()) }
    }
    pub fn run_bindings(&self, run_id: &str) -> Result<String, CoreError> {
        let call = self.frames.bindings;
        let id = CString::new(run_id)?;
        unsafe { self.take_owned(call(id.as_ptr())) }
    }
    pub fn capture_frame(
        self: &Arc<Self>,
        run_id: &str,
        metadata_json: &str,
        options_json: &str,
    ) -> Result<Frame, CoreError> {
        let call = self.frames.capture;
        let (id, free) = (self.frames.run_id, self.frames.free);
        let (run, metadata, options) = (
            CString::new(run_id)?,
            CString::new(metadata_json)?,
            CString::new(options_json)?,
        );
        let mut raw = std::ptr::null_mut();
        unsafe {
            self.frame_status(call(
                run.as_ptr(),
                metadata.as_ptr(),
                options.as_ptr(),
                &mut raw,
            ))?;
            Frame::adopt(Arc::clone(self), raw, id, free)
        }
    }
    pub fn load_frame(self: &Arc<Self>, path: &Path, max_bytes: u64) -> Result<Frame, CoreError> {
        let call = self.frames.load;
        let (id, free) = (self.frames.run_id, self.frames.free);
        let path = CString::new(
            path.to_str()
                .ok_or_else(|| CoreError::Operation("archive path must be UTF-8".into()))?,
        )?;
        let mut raw = std::ptr::null_mut();
        unsafe {
            self.frame_status(call(path.as_ptr(), max_bytes, &mut raw))?;
            Frame::adopt(Arc::clone(self), raw, id, free)
        }
    }
    pub fn load_frame_cancellable(
        self: &Arc<Self>,
        path: &Path,
        max_bytes: u64,
        check: CancelCheck<'_>,
    ) -> Result<Frame, CoreError> {
        let call = self.frames.load_ex;
        let (id, free) = (self.frames.run_id, self.frames.free);
        let path = CString::new(
            path.to_str()
                .ok_or_else(|| CoreError::Operation("archive path must be UTF-8".into()))?,
        )?;
        let mut raw = std::ptr::null_mut();
        unsafe {
            self.frame_status(call(
                path.as_ptr(),
                max_bytes,
                Some(cancelled),
                &check as *const _ as *mut c_void,
                &mut raw,
            ))?;
            Frame::adopt(Arc::clone(self), raw, id, free)
        }
    }
    pub fn create_session(self: &Arc<Self>, options_json: &str) -> Result<Session, CoreError> {
        let call = self.frames.create;
        let free = self.frames.session_free;
        let options = CString::new(options_json)?;
        let mut raw = std::ptr::null_mut();
        unsafe {
            self.frame_status(call(options.as_ptr(), &mut raw))?;
        }
        Ok(Session {
            inner: Arc::new(SessionInner {
                raw: NonNull::new(raw).ok_or(CoreError::NullReturn)?,
                core: Arc::clone(self),
                free,
            }),
        })
    }
    /// Start with typed results owned by a frame. The frame remains retained until run disposal.
    ///
    /// # Safety
    /// The callback and user value must satisfy the same contract as [`RunHandle::start`].
    pub unsafe fn run_with_frame<T>(
        self: &Arc<Self>,
        spec: RunSpec<'_>,
        frame: &Frame,
        bindings_json: &str,
        cb: EventCb,
        user: Box<T>,
    ) -> Result<RunHandle, CoreError> {
        // SAFETY: cb 与 user 由调用方按 RunHandle::start 的约定保证。
        unsafe {
            RunHandle::start_inner(
                Arc::clone(self),
                spec,
                cb,
                user,
                Some((frame, bindings_json)),
            )
        }
    }
}
