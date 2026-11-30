use super::*;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ProfileEnvelope {
    descriptor: WireDescriptor,
    #[serde(rename = "cloudId")]
    cloud_id: String,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WireDescriptor {
    schema_version: serde_json::Value,
    frame: serde_json::Value,
    unit: serde_json::Value,
    plane: serde_json::Value,
    handedness: serde_json::Value,
    sample_order: serde_json::Value,
    source_id: serde_json::Value,
    source_count: serde_json::Value,
}

/// LYPR 帧头里 metadataBytes 的上限：JSON envelope 最多 16384 字节（docs/profile-host-protocol.md）。
pub const LYPR_METADATA_MAX_BYTES: usize = 16384;

#[repr(C)]
pub struct ProfileInputOpaque {
    _private: [u8; 0],
}

#[repr(C)]
pub struct RunProfileInputRaw {
    pub node_id: *const c_char,
    pub port: *const c_char,
    pub count: u32,
    pub xyz: *const f32,
    pub intensity: *const f32,
    pub normals: *const f32,
    pub rgb: *const u8,
    pub descriptor_json: *const c_char,
    pub validity: *const u8,
    pub source_indices: *const u32,
    pub handle: *const ProfileInputOpaque,
}

#[derive(Clone, Debug)]
pub struct RunProfileInput {
    pub node_id: String,
    pub port: String,
    pub xyz: Vec<f32>,
    pub intensity: Vec<f32>,
    pub normals: Vec<f32>,
    pub rgb: Vec<u8>,
    pub descriptor_json: String,
    pub validity: Vec<u8>,
    pub source_indices: Vec<u32>,
    pub retained: Option<ProfileInputHandle>,
}

impl RunProfileInput {
    pub fn validate_buffers(&self) -> Result<(), CoreError> {
        if self.retained.is_some() {
            return Ok(());
        }
        let n = self.xyz.len() / 3;
        if !self.xyz.len().is_multiple_of(3)
            || n > u32::MAX as usize
            || self.validity.len() != n
            || self.source_indices.len() != n
            || (!self.intensity.is_empty() && self.intensity.len() != n)
            || (!self.normals.is_empty() && self.normals.len() != 3 * n)
            || (!self.rgb.is_empty() && self.rgb.len() != 3 * n)
        {
            return Err(CoreError::Operation(
                "Profile input buffer lengths do not agree".into(),
            ));
        }
        Ok(())
    }
}

struct InputHandleInner {
    raw: std::ptr::NonNull<ProfileInputOpaque>,
    _core: Arc<Core>,
    free: FreeInput,
}
// SAFETY: 句柄指向 core 里不可变的 Profile 副本，引用计数在 core 侧有同步，可以在任意线程释放。
unsafe impl Send for InputHandleInner {}
// SAFETY: 共享 &InputHandleInner 只会把句柄交给 core 读取，不会改它。
unsafe impl Sync for InputHandleInner {}
impl Drop for InputHandleInner {
    fn drop(&mut self) {
        // SAFETY: raw 是 core 交出的句柄，InputHandleInner 是它唯一的所有者，这里只释放一次。
        unsafe { (self.free)(self.raw.as_ptr()) }
    }
}
#[derive(Clone)]
pub struct ProfileInputHandle {
    inner: Arc<InputHandleInner>,
}
impl std::fmt::Debug for ProfileInputHandle {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProfileInputHandle")
            .field("raw", &self.inner.raw)
            .finish()
    }
}
impl ProfileInputHandle {
    pub(crate) fn raw(&self) -> *const ProfileInputOpaque {
        self.inner.raw.as_ptr()
    }
}
type CreateInput =
    unsafe extern "C" fn(*const RunProfileInputRaw, *mut *mut ProfileInputOpaque) -> *mut c_char;
type CaptureInput = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    *mut *mut ProfileInputOpaque,
) -> *mut c_char;
type FreeInput = unsafe extern "C" fn(*mut ProfileInputOpaque);

#[repr(C)]
pub(crate) struct ProfileViewRaw {
    point_count: u32,
    total_points: u32,
    offset: u32,
    flags: u32,
    cloud_id: u64,
    descriptor_json: *const c_char,
    xyz: *const f32,
    intensity: *const f32,
    normals: *const f32,
    rgb: *const u8,
    validity: *const u8,
    source_indices: *const u32,
    handle: *mut c_void,
}

type Output = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    u32,
    u32,
    *mut ProfileViewRaw,
) -> i32;
type Free = unsafe extern "C" fn(*mut ProfileViewRaw);
type Plan = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const *const c_char,
    usize,
    *const c_char,
    *const RunInputRaw,
    usize,
    *const RunImageInputRaw,
    usize,
    *const RunProfileInputRaw,
    usize,
) -> *mut c_char;
type Evict = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const *const c_char,
    usize,
    i32,
    *const c_char,
    *const RunInputRaw,
    usize,
    *const RunImageInputRaw,
    usize,
    *const RunProfileInputRaw,
    usize,
) -> *mut c_char;
type Effective = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    *const RunInputRaw,
    usize,
    *const RunImageInputRaw,
    usize,
    *const RunProfileInputRaw,
    usize,
) -> *mut c_char;

pub(crate) struct Functions {
    create_input: CreateInput,
    capture_input: CaptureInput,
    free_input: FreeInput,
    output: Output,
    free: Free,
    plan: Plan,
    evict: Evict,
    effective: Effective,
}

impl Functions {
    pub(crate) fn load(lib: &Library) -> Result<Self, CoreError> {
        // SAFETY: 每个字段的函数指针类型与 c_api.h 中同名导出的签名一致。
        unsafe {
            Ok(Self {
                create_input: symbol(lib, "lyflow_profile_input_create")?,
                capture_input: symbol(lib, "lyflow_profile_input_capture")?,
                free_input: symbol(lib, "lyflow_profile_input_free")?,
                output: symbol(lib, "lyflow_output_profile")?,
                free: symbol(lib, "lyflow_profile_view_free")?,
                plan: symbol(lib, "lyflow_plan_inputs_ex")?,
                evict: symbol(lib, "lyflow_cache_evict_inputs_ex")?,
                effective: symbol(lib, "lyflow_effective_params_inputs_ex")?,
            })
        }
    }
}

pub struct ProfileView {
    raw: ProfileViewRaw,
    core: Arc<Core>,
}

impl ProfileView {
    pub fn point_count(&self) -> u32 {
        self.raw.point_count
    }
    pub fn total_points(&self) -> u32 {
        self.raw.total_points
    }
    pub fn offset(&self) -> u32 {
        self.raw.offset
    }
    pub fn flags(&self) -> u32 {
        self.raw.flags
    }
    pub fn cloud_id(&self) -> u64 {
        self.raw.cloud_id
    }
    pub fn descriptor_json(&self) -> &str {
        // SAFETY: descriptor_json 是视图持有的 NUL 结尾字符串或 null，视图存活期间不会被释放。
        unsafe { static_cstr(self.raw.descriptor_json) }
            .and_then(|c| c.to_str().ok())
            .unwrap_or("")
    }
    pub fn xyz(&self) -> &[f32] {
        // SAFETY: xyz 是每点 3 个 f32 的列。
        unsafe { self.column(self.raw.xyz, 3) }
    }
    pub fn intensity(&self) -> &[f32] {
        // SAFETY: intensity 是每点 1 个 f32 的列或 null。
        unsafe { self.column(self.raw.intensity, 1) }
    }
    pub fn normals(&self) -> &[f32] {
        // SAFETY: normals 是每点 3 个 f32 的列或 null。
        unsafe { self.column(self.raw.normals, 3) }
    }
    pub fn rgb(&self) -> &[u8] {
        // SAFETY: rgb 是每点 3 个 u8 的列或 null。
        unsafe { self.column(self.raw.rgb, 3) }
    }
    pub fn validity(&self) -> &[u8] {
        // SAFETY: validity 是每点 1 个 u8 的列。
        unsafe { self.column(self.raw.validity, 1) }
    }
    pub fn source_indices(&self) -> &[u32] {
        // SAFETY: source_indices 是每点 1 个 u32 的列。
        unsafe { self.column(self.raw.source_indices, 1) }
    }
    /// # Safety
    /// `data` 是本视图 raw 里的一列（或 null），core 交出的长度为 point_count × width。
    unsafe fn column<T>(&self, data: *const T, width: usize) -> &[T] {
        // SAFETY: 按本函数的约定；视图持有缓冲直到 Drop 还给 core。
        unsafe { borrowed_slice(data, self.raw.point_count as usize * width) }
    }
}

impl Drop for ProfileView {
    fn drop(&mut self) {
        // SAFETY: raw 是 lyflow_output_profile 填好的视图，只还一次。
        unsafe { (self.core.profiles.free)(&mut self.raw) }
    }
}

impl Core {
    pub fn load_profile_input(
        self: &Arc<Self>,
        path: &std::path::Path,
        node_id: &str,
        port: &str,
        max_bytes: usize,
    ) -> Result<RunProfileInput, CoreError> {
        use std::io::Read;
        let file = std::fs::File::open(path)
            .map_err(|e| CoreError::Operation(format!("LYPR open: {e}")))?;
        let mut bytes = Vec::new();
        file.take((max_bytes as u64).saturating_add(1))
            .read_to_end(&mut bytes)
            .map_err(|e| CoreError::Operation(format!("LYPR read: {e}")))?;
        self.profile_input_from_lypr(&bytes, node_id, port, max_bytes)
    }

    pub fn profile_input_from_lypr(
        self: &Arc<Self>,
        bytes: &[u8],
        node_id: &str,
        port: &str,
        max_bytes: usize,
    ) -> Result<RunProfileInput, CoreError> {
        let invalid = |why: &str| CoreError::Operation(format!("LYPR: {why}"));
        if bytes.len() > max_bytes {
            return Err(invalid("input exceeds byte budget"));
        }
        if bytes.len() < 32 {
            return Err(invalid("truncated 32-byte header"));
        }
        let word = |i: usize| u32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap());
        if word(0) != 0x5250594c || word(1) != 1 || word(7) != 0 {
            return Err(invalid("unsupported magic, version or reserved header"));
        }
        let n = word(2) as usize;
        let flags = word(5);
        if flags & !7 != 0 {
            return Err(invalid("unknown channel flags"));
        }
        if word(4) != 0 || word(3) != word(2) {
            return Err(invalid(
                "input requires the full profile: offset=0 and totalPoints=count",
            ));
        }
        let metadata_size = word(6) as usize;
        if metadata_size == 0
            || metadata_size > LYPR_METADATA_MAX_BYTES
            || metadata_size > bytes.len() - 32
        {
            return Err(invalid(&format!(
                "invalid metadata length (maximum {LYPR_METADATA_MAX_BYTES} bytes)"
            )));
        }
        let metadata_end = 32 + metadata_size;
        let aligned = |value: usize| value.checked_add(3).map(|v| v & !3);
        let data_start = aligned(metadata_end).ok_or_else(|| invalid("size overflow"))?;
        let float_width =
            12 + if flags & 1 != 0 { 4 } else { 0 } + if flags & 2 != 0 { 12 } else { 0 };
        let rgb_width = if flags & 4 != 0 { 3 } else { 0 };
        let float_end = n
            .checked_mul(float_width)
            .and_then(|v| data_start.checked_add(v))
            .ok_or_else(|| invalid("channel size overflow"))?;
        let rgb_end = n
            .checked_mul(rgb_width)
            .and_then(|v| float_end.checked_add(v))
            .ok_or_else(|| invalid("RGB size overflow"))?;
        let validity_start = aligned(rgb_end).ok_or_else(|| invalid("size overflow"))?;
        let validity_end = validity_start
            .checked_add(n)
            .ok_or_else(|| invalid("size overflow"))?;
        let indices_start = aligned(validity_end).ok_or_else(|| invalid("size overflow"))?;
        let end = n
            .checked_mul(4)
            .and_then(|v| indices_start.checked_add(v))
            .ok_or_else(|| invalid("index size overflow"))?;
        if end > max_bytes || end != bytes.len() {
            return Err(invalid(
                "channel lengths disagree, trailing data or byte budget exceeded",
            ));
        }
        for (start, end) in [
            (metadata_end, data_start),
            (rgb_end, validity_start),
            (validity_end, indices_start),
        ] {
            if bytes[start..end].iter().any(|v| *v != 0) {
                return Err(invalid("padding must contain only zero bytes"));
            }
        }
        let metadata: ProfileEnvelope = serde_json::from_slice(&bytes[32..metadata_end])
            .map_err(|e| invalid(&format!("invalid UTF-8 JSON envelope/descriptor: {e}")))?;
        let cloud_id = &metadata.cloud_id;
        if cloud_id.is_empty()
            || !cloud_id.bytes().all(|c| c.is_ascii_digit())
            || cloud_id.parse::<u64>().is_err()
        {
            return Err(invalid("cloudId must be a decimal uint64 string"));
        }
        let mut position = data_start;
        let mut floats = |width: usize| {
            let end = position + n * width * 4;
            let values = bytes[position..end]
                .chunks_exact(4)
                .map(|v| f32::from_le_bytes(v.try_into().unwrap()))
                .collect::<Vec<_>>();
            position = end;
            values
        };
        let xyz = floats(3);
        let intensity = if flags & 1 != 0 {
            floats(1)
        } else {
            Vec::new()
        };
        let normals = if flags & 2 != 0 {
            floats(3)
        } else {
            Vec::new()
        };
        let mut input = RunProfileInput {
            node_id: node_id.into(),
            port: port.into(),
            xyz,
            intensity,
            normals,
            rgb: bytes[float_end..rgb_end].to_vec(),
            descriptor_json: serde_json::to_string(&metadata.descriptor)
                .map_err(|e| invalid(&format!("invalid descriptor: {e}")))?,
            validity: bytes[validity_start..validity_end].to_vec(),
            source_indices: bytes[indices_start..]
                .chunks_exact(4)
                .map(|v| u32::from_le_bytes(v.try_into().unwrap()))
                .collect(),
            retained: None,
        };
        input.retained = Some(self.retain_profile_input(&input)?);
        Ok(input)
    }
    pub fn retain_profile_input(
        self: &Arc<Self>,
        input: &RunProfileInput,
    ) -> Result<ProfileInputHandle, CoreError> {
        let create = self.profiles.create_input;
        let free = self.profiles.free_input;
        let raw = RawInputs::with_profiles(&[], &[], std::slice::from_ref(input))?;
        let mut handle = std::ptr::null_mut();
        // SAFETY: 输入缓冲与字符串都活到调用返回（core 拷一份留在句柄里）；handle 是出参，成功时下面立刻接手。
        unsafe { self.frame_status(create(ptr_or_null(&raw.profiles), &mut handle))? };
        let raw = std::ptr::NonNull::new(handle).ok_or(CoreError::NullReturn)?;
        Ok(ProfileInputHandle {
            inner: Arc::new(InputHandleInner {
                raw,
                _core: Arc::clone(self),
                free,
            }),
        })
    }
    pub fn capture_profile_input(
        self: &Arc<Self>,
        run: &str,
        node: &str,
        port: &str,
    ) -> Result<ProfileInputHandle, CoreError> {
        let capture = self.profiles.capture_input;
        let free = self.profiles.free_input;
        let r = CString::new(run)?;
        let n = CString::new(node)?;
        let p = CString::new(port)?;
        let mut handle = std::ptr::null_mut();
        // SAFETY: 字符串活到调用返回；handle 是出参，成功时下面立刻接手。
        unsafe { self.frame_status(capture(r.as_ptr(), n.as_ptr(), p.as_ptr(), &mut handle))? };
        let raw = std::ptr::NonNull::new(handle).ok_or(CoreError::NullReturn)?;
        Ok(ProfileInputHandle {
            inner: Arc::new(InputHandleInner {
                raw,
                _core: Arc::clone(self),
                free,
            }),
        })
    }
    pub fn output_profile(
        self: &Arc<Self>,
        run_id: &str,
        node_id: &str,
        port: &str,
        offset: u32,
        count: u32,
    ) -> Result<ProfileView, CoreError> {
        let call = self.profiles.output;
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        let p = CString::new(port)?;
        // SAFETY: ProfileViewRaw 是 #[repr(C)] 的整数与裸指针，全零就是空视图。
        let mut raw: ProfileViewRaw = unsafe { std::mem::zeroed() };
        // SAFETY: 字符串活到调用返回；raw 是本函数里的出参，core 只在返回 0 时填好它。
        if unsafe { call(r.as_ptr(), n.as_ptr(), p.as_ptr(), offset, count, &mut raw) } != 0 {
            return Err(CoreError::NoSuchOutput);
        }
        Ok(ProfileView {
            raw,
            core: Arc::clone(self),
        })
    }

    #[expect(clippy::too_many_arguments, reason = "参数与 C ABI 导出逐一对应")]
    pub fn plan_with_profiles(
        &self,
        graph_json: &str,
        base_dir: &str,
        targets: &[String],
        params_json: Option<&str>,
        clouds: &[RunInput],
        images: &[RunImageInput],
        profiles: &[RunProfileInput],
    ) -> Result<String, CoreError> {
        let call = self.profiles.plan;
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        let ids = CStringArray::new(targets)?;
        let raw = RawInputs::with_profiles(clouds, images, profiles)?;
        // SAFETY: 字符串、指针数组与注入缓冲都活到调用返回；core 在调用内拷走。
        unsafe {
            self.take_owned(call(
                g.as_ptr(),
                b.as_ptr(),
                ids.as_ptr(),
                ids.len(),
                opt_ptr(&p),
                ptr_or_null(&raw.clouds),
                raw.clouds.len(),
                ptr_or_null(&raw.images),
                raw.images.len(),
                ptr_or_null(&raw.profiles),
                raw.profiles.len(),
            ))
        }
    }

    #[expect(clippy::too_many_arguments, reason = "参数与 C ABI 导出逐一对应")]
    pub fn cache_evict_with_profiles(
        &self,
        graph_json: &str,
        base_dir: &str,
        nodes: &[String],
        downstream: bool,
        params_json: Option<&str>,
        clouds: &[RunInput],
        images: &[RunImageInput],
        profiles: &[RunProfileInput],
    ) -> Result<String, CoreError> {
        let call = self.profiles.evict;
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        let ids = CStringArray::new(nodes)?;
        let raw = RawInputs::with_profiles(clouds, images, profiles)?;
        // SAFETY: 字符串、指针数组与注入缓冲都活到调用返回；core 在调用内拷走。
        unsafe {
            self.take_owned(call(
                g.as_ptr(),
                b.as_ptr(),
                ids.as_ptr(),
                ids.len(),
                i32::from(downstream),
                opt_ptr(&p),
                ptr_or_null(&raw.clouds),
                raw.clouds.len(),
                ptr_or_null(&raw.images),
                raw.images.len(),
                ptr_or_null(&raw.profiles),
                raw.profiles.len(),
            ))
        }
    }

    pub fn effective_params_with_profiles(
        &self,
        graph_json: &str,
        base_dir: &str,
        params_json: Option<&str>,
        clouds: &[RunInput],
        images: &[RunImageInput],
        profiles: &[RunProfileInput],
    ) -> Result<String, CoreError> {
        let call = self.profiles.effective;
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        let raw = RawInputs::with_profiles(clouds, images, profiles)?;
        // SAFETY: 字符串与注入缓冲都活到调用返回；core 在调用内拷走。
        unsafe {
            self.take_owned(call(
                g.as_ptr(),
                b.as_ptr(),
                opt_ptr(&p),
                ptr_or_null(&raw.clouds),
                raw.clouds.len(),
                ptr_or_null(&raw.images),
                raw.images.len(),
                ptr_or_null(&raw.profiles),
                raw.profiles.len(),
            ))
        }
    }
}
