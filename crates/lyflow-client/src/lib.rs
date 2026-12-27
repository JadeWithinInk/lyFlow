//! C ABI 边界的 Rust 侧：加载 core DLL、调用、把 C 的堆内存拷成 Rust 的、立刻还回去。
//! 所有调用都经 `Core` 里那张函数表。
//!
//! 这是 `lyflow/client.hpp`（C++ header-only 客户端，见 docs/embedding.md）的 Rust 对应物：
//! 不构建 core、不链接任何库、不含 build.rs，core 是运行时按给定路径加载的 DLL（ADR-0004）。
//! core 的 `LYFLOW_ABI_VERSION` 与引擎版本必须与 `ABI_VERSION` 属于同一 主.次 系列：补丁版本不破坏 C ABI。
//!
//! 进程级单例、DLL 路径解析与热重载**不在这里** —— 那是宿主自己的事，桥接层的那一份在
//! `bridge/src/core_ffi.rs`。

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::Path;
use std::sync::Arc;

use libloading::Library;

mod frames;
mod profiles;
pub use frames::{Frame, Session};
pub use profiles::{
    LYPR_METADATA_MAX_BYTES, ProfileInputHandle, ProfileView, RunProfileInput, RunProfileInputRaw,
};

// ------------- C ABI 的类型镜像，与 core/include/lyflow/c_api.h 一一对应

pub(crate) type EventCb = unsafe extern "C" fn(*const c_char, *mut c_void);

/// 客户端的产品版本。core 的 LYFLOW_ABI_VERSION（core/include/lyflow/c_api.h）与它同属一个 主.次 系列才能加载。
pub const ABI_VERSION: &str = env!("CARGO_PKG_VERSION");

fn series(version: &str) -> Option<(u64, u64)> {
    let mut parts = version.split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// 同一 主.次 系列的 core 与本客户端兼容；补丁版本不破坏 C ABI。
pub fn abi_compatible(version: &str) -> bool {
    series(version).is_some() && series(version) == series(ABI_VERSION)
}

/// C ABI 的数组参数约定「NULL/0 = 没有」：空切片交 null，不交悬空指针。
fn ptr_or_null<T>(items: &[T]) -> *const T {
    if items.is_empty() {
        std::ptr::null()
    } else {
        items.as_ptr()
    }
}

/// 可选字符串参数的指针：None 交 null。
fn opt_ptr(text: &Option<CString>) -> *const c_char {
    text.as_ref().map_or(std::ptr::null(), |c| c.as_ptr())
}

/// 把 core 借出的一段缓冲看成切片；null 或长度 0 都是空切片。
///
/// # Safety
/// `data` 非空且 `len > 0` 时，必须指向 `len` 个连续、已初始化的 `T`，并且在 `'a` 内不被释放或改写。
unsafe fn borrowed_slice<'a, T>(data: *const T, len: usize) -> &'a [T] {
    if data.is_null() || len == 0 {
        &[]
    } else {
        // SAFETY: 指针非空、长度非零，其余条件由调用方按本函数的约定保证。
        unsafe { std::slice::from_raw_parts(data, len) }
    }
}

/// 成功是 GraphDoc 对象，失败是诊断数组 —— 与 lyflow_plan 同一套区分办法。
fn graph_or_diagnostics(raw: String) -> Result<String, CoreError> {
    if raw.starts_with('{') {
        Ok(raw)
    } else {
        Err(CoreError::Diagnostics(raw))
    }
}

/// DLL 里的静态字符串（版本号、源码修订），null 给 None。
///
/// # Safety
/// `raw` 为 null，或指向在 `'a` 内有效的 NUL 结尾字符串。
unsafe fn static_cstr<'a>(raw: *const c_char) -> Option<&'a CStr> {
    // SAFETY: 非空时按本函数的约定有效。
    (!raw.is_null()).then(|| unsafe { CStr::from_ptr(raw) })
}

/// 一组 C 字符串和指向它们的指针数组（targets、isolate、force、节点 id、库目录）。
/// 指针借的是 `_owned` 里各 CString 的堆缓冲，所以它活着指针才有效。
struct CStringArray {
    _owned: Vec<CString>,
    ptrs: Vec<*const c_char>,
}

impl CStringArray {
    fn new(items: &[String]) -> Result<Self, std::ffi::NulError> {
        let owned = items
            .iter()
            .map(|s| CString::new(s.as_str()))
            .collect::<Result<Vec<_>, _>>()?;
        let ptrs = owned.iter().map(|c| c.as_ptr()).collect();
        Ok(CStringArray {
            _owned: owned,
            ptrs,
        })
    }

    fn as_ptr(&self) -> *const *const c_char {
        ptr_or_null(&self.ptrs)
    }

    fn len(&self) -> usize {
        self.ptrs.len()
    }
}

/// 运行时注入一个源节点的输出。缓冲由调用方持有到 `lyflow_run_start` 返回。
#[repr(C)]
pub struct RunInputRaw {
    pub node_id: *const c_char,
    pub port: *const c_char,
    pub kind: i32,
    pub count: u32,
    pub xyz: *const f32,
    pub intensity: *const f32,
    pub normals: *const f32,
    pub rgb: *const u8,
}

pub const INPUT_POINT_CLOUD: i32 = 0;

/// 运行时注入一张图像。另开结构体：`RunInputRaw` 是数组元素，改大小就破坏 ABI。
#[repr(C)]
pub struct RunImageInputRaw {
    pub node_id: *const c_char,
    pub port: *const c_char,
    pub width: u32,
    pub height: u32,
    pub channels: u32,
    pub depth: u32,
    pub row_bytes: u32,
    pub reserved: u32,
    pub pixels: *const u8,
}

#[repr(C)]
pub struct RunOptionsRaw {
    pub run_id: *const c_char,
    pub base_dir: *const c_char,
    pub targets: *const *const c_char,
    pub target_count: usize,
    pub max_parallel: i32,
    pub cache_budget_bytes: u64,
    pub mode: i32,
    pub preview_max_points: u32,
    pub preview_budget_ms: u32,
    pub no_reuse: i32,
    pub inputs: *const RunInputRaw,
    pub input_count: usize,
    /// 顶层图参数的取值，JSON 对象；NULL = 全用 default。
    pub params_json: *const c_char,
    /// 只运行这些节点（docs/node-run-plan.md）；NULL/0 = 普通运行。
    pub isolate: *const *const c_char,
    pub isolate_count: usize,
    /// 强制重算这些节点；NULL/0 = 没有。
    pub force: *const *const c_char,
    pub force_count: usize,
    /// 运行时注入的图像；NULL/0 = 没有。
    pub image_inputs: *const RunImageInputRaw,
    pub image_input_count: usize,
    pub profile_inputs: *const RunProfileInputRaw,
    pub profile_input_count: usize,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CloudViewRaw {
    pub point_count: u32,
    pub total_points: u32,
    pub flags: u32,
    pub reserved: u32,
    pub bounds: [f32; 6],
    pub xyz: *const f32,
    pub intensity: *const f32,
    pub normals: *const f32,
    /// 3 * point_count 个 0..255，或 null（加在 handle 之前）。
    pub rgb: *const u8,
    pub handle: *mut c_void,
}

pub const CLOUD_HAS_INTENSITY: u32 = 1;
pub const CLOUD_HAS_NORMALS: u32 = 2;
pub const CLOUD_HAS_RGB: u32 = 4;

#[repr(C)]
#[derive(Clone, Copy)]
pub struct TensorViewRaw {
    pub rank: u32,
    pub count: u32,
    pub offset: u64,
    pub total: u64,
    pub shape: *const i64,
    pub data: *const f32,
    pub handle: *mut c_void,
}

/// 图像的一级、一段行（docs/image-plan.md §5.1）。
#[repr(C)]
#[derive(Clone, Copy)]
pub struct ImageViewRaw {
    pub width: u32,
    pub height: u32,
    pub channels: u32,
    pub depth: u32,
    pub level: u32,
    pub full_width: u32,
    pub full_height: u32,
    pub row_offset: u32,
    pub row_count: u32,
    pub row_bytes: u32,
    pub pixels: *const u8,
    pub handle: *mut c_void,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct IndicesViewRaw {
    pub count: u32,
    pub total: u32,
    pub source_cloud_id: u64,
    pub values: *const i32,
    pub handle: *mut c_void,
}

/// 一次运行注入的一片点云。Rust 侧持有缓冲，转成 RunInputRaw 交给 core。
#[derive(Clone, Debug)]
pub struct RunInput {
    pub node_id: String,
    pub port: String,
    /// 交错的 x,y,z。其余三个通道要么为空，要么与点数对齐，否则返回错误，不交给 core。
    pub xyz: Vec<f32>,
    pub intensity: Vec<f32>,
    pub normals: Vec<f32>,
    pub rgb: Vec<u8>,
}

/// 一次运行注入的一张图像。像素行主序、通道交错、RGB 顺序、行紧排；
/// `depth` 是每通道字节数（1 = u8，2 = u16，4 = f32）。
#[derive(Clone, Debug)]
pub struct RunImageInput {
    pub node_id: String,
    pub port: String,
    pub width: u32,
    pub height: u32,
    pub channels: u32,
    pub depth: u32,
    pub pixels: Vec<u8>,
}

impl RunImageInput {
    /// 交给 core 的像素指针。`pixels` 比 宽 × 高 × 通道 × 位深 短（或乘出来溢出）时给 null：
    /// core 按紧排读满 `width * channels * depth * height` 字节，短了就是越界读；给 null 则把它当成
    /// 不完整的图像，报在那个节点上（bad_input）。多给的尾巴不读。
    pub fn pixels_ptr(&self) -> *const u8 {
        let need = (self.width as u64)
            .checked_mul(self.height as u64)
            .and_then(|n| n.checked_mul(self.channels as u64))
            .and_then(|n| n.checked_mul(self.depth as u64));
        match need {
            Some(n) if n > 0 && (self.pixels.len() as u64) >= n => self.pixels.as_ptr(),
            _ => std::ptr::null(),
        }
    }
}

/// 核对一片点云各通道的长度，返回点数。C ABI 只传点数，core 按它读满每个非空通道，短了就是越界读。
fn checked_point_count(
    node_id: &str,
    port: &str,
    xyz: &[f32],
    intensity: &[f32],
    normals: &[f32],
    rgb: &[u8],
) -> Result<u32, CoreError> {
    let fail = |detail: String| {
        CoreError::Operation(format!("注入到节点 {node_id} 端口 {port} 的数据{detail}"))
    };
    if !xyz.len().is_multiple_of(3) {
        return Err(fail(format!(
            " xyz 长度为 {}，应为 3 的倍数（每点 x、y、z）",
            xyz.len()
        )));
    }
    let points = xyz.len() / 3;
    for (channel, len, per_point) in [
        ("intensity", intensity.len(), 1),
        ("normals", normals.len(), 3),
        ("rgb", rgb.len(), 3),
    ] {
        if len != 0 && len != points * per_point {
            return Err(fail(format!(
                "有 {points} 个点，{channel} 长度为 {len}，应为 {} 或留空",
                points * per_point
            )));
        }
    }
    u32::try_from(points)
        .map_err(|_| fail(format!("有 {points} 个点，点数字段最多表示 {}", u32::MAX)))
}

/// `RunInput` / `RunImageInput` 摊成 C ABI 的两个数组。指针借的是调用方的缓冲与这里的 CString，
/// 所以它活着指针才有效；core 在调用里就拷走，调用返回后即可丢。运行、带注入的计划与清缓存共用它，
/// 三处交给 core 的是同一种摊法，core 算出的注入摘要（进 cacheKey）才一致。
struct RawInputs<'a> {
    // 顺序有意义：clouds / images 里的指针指向 names 的 CString，先丢指针。
    clouds: Vec<RunInputRaw>,
    images: Vec<RunImageInputRaw>,
    profiles: Vec<RunProfileInputRaw>,
    _names: Vec<CString>,
    _borrow: std::marker::PhantomData<&'a [RunInput]>,
}

impl<'a> RawInputs<'a> {
    fn new(inputs: &'a [RunInput], images: &'a [RunImageInput]) -> Result<Self, CoreError> {
        Self::new_impl(inputs, images, &[])
    }

    fn with_profiles(
        inputs: &'a [RunInput],
        images: &'a [RunImageInput],
        profiles: &'a [RunProfileInput],
    ) -> Result<Self, CoreError> {
        for profile in profiles {
            profile.validate_buffers()?;
        }
        Self::new_impl(inputs, images, profiles)
    }

    fn new_impl(
        inputs: &'a [RunInput],
        images: &'a [RunImageInput],
        profiles: &'a [RunProfileInput],
    ) -> Result<Self, CoreError> {
        let mut names = Vec::with_capacity(2 * (inputs.len() + images.len()) + 3 * profiles.len());
        // CString 的缓冲在堆上，Vec 扩容只搬句柄，指针不失效。
        let mut name = |text: &str| -> Result<*const c_char, std::ffi::NulError> {
            let owned = CString::new(text)?;
            let ptr = owned.as_ptr();
            names.push(owned);
            Ok(ptr)
        };
        let mut clouds = Vec::with_capacity(inputs.len());
        for i in inputs {
            clouds.push(RunInputRaw {
                node_id: name(&i.node_id)?,
                port: name(&i.port)?,
                kind: INPUT_POINT_CLOUD,
                count: checked_point_count(
                    &i.node_id,
                    &i.port,
                    &i.xyz,
                    &i.intensity,
                    &i.normals,
                    &i.rgb,
                )?,
                xyz: i.xyz.as_ptr(),
                intensity: ptr_or_null(&i.intensity),
                normals: ptr_or_null(&i.normals),
                rgb: ptr_or_null(&i.rgb),
            });
        }
        let mut raw_images = Vec::with_capacity(images.len());
        for i in images {
            raw_images.push(RunImageInputRaw {
                node_id: name(&i.node_id)?,
                port: name(&i.port)?,
                width: i.width,
                height: i.height,
                channels: i.channels,
                depth: i.depth,
                row_bytes: 0,
                reserved: 0,
                pixels: i.pixels_ptr(),
            });
        }
        let mut raw_profiles = Vec::with_capacity(profiles.len());
        for i in profiles {
            raw_profiles.push(RunProfileInputRaw {
                node_id: name(&i.node_id)?,
                port: name(&i.port)?,
                count: (i.xyz.len() / 3) as u32,
                xyz: i.xyz.as_ptr(),
                intensity: ptr_or_null(&i.intensity),
                normals: ptr_or_null(&i.normals),
                rgb: ptr_or_null(&i.rgb),
                descriptor_json: name(&i.descriptor_json)?,
                validity: i.validity.as_ptr(),
                source_indices: i.source_indices.as_ptr(),
                handle: i.retained.as_ref().map_or(std::ptr::null(), |h| h.raw()),
            });
        }
        Ok(RawInputs {
            clouds,
            images: raw_images,
            profiles: raw_profiles,
            _names: names,
            _borrow: std::marker::PhantomData,
        })
    }

    fn is_empty(&self) -> bool {
        self.clouds.is_empty() && self.images.is_empty() && self.profiles.is_empty()
    }
}

/// 一次运行的全部选项。写成位置参数就没人读得懂了。
#[derive(Clone)]
pub struct RunSpec<'a> {
    pub graph_json: &'a str,
    pub run_id: &'a str,
    pub base_dir: &'a str,
    pub targets: &'a [String],
    /// 0 = min(4, 核数)。
    pub max_parallel: i32,
    /// 0 = full，1 = preview（ADR-0011）。
    pub mode: i32,
    pub preview_max_points: u32,
    pub preview_budget_ms: u32,
    /// 本次运行不复用结果仓里的旧结果。不动别的 run 的结果（对比 `cache_clear`）。
    pub no_reuse: bool,
    /// 运行时注入的源数据（ADR-0017）。
    pub inputs: &'a [RunInput],
    /// 运行时注入的图像。
    pub image_inputs: &'a [RunImageInput],
    pub profile_inputs: &'a [RunProfileInput],
    /// 顶层图参数的取值，JSON 对象 `{ 名字: 值 }`。None = 全用图里的 default。
    pub params_json: Option<&'a str>,
    /// 只运行这些节点（docs/node-run-plan.md）。空 = 普通运行。给了它 core 就忽略
    /// `targets`、改用同一组 id；上游只许命中缓存，缺结果时整次运行以 upstream_not_ready 失败。
    /// 它们自己照常查缓存，要真跑一遍另给 `force`。
    pub isolate: &'a [String],
    /// 强制重算这些节点：跳过缓存、真跑、结果覆盖写回。可与 targets / isolate / preview 组合。
    pub force: &'a [String],
}

impl<'a> RunSpec<'a> {
    pub fn new(
        graph_json: &'a str,
        run_id: &'a str,
        base_dir: &'a str,
        targets: &'a [String],
    ) -> Self {
        RunSpec {
            graph_json,
            run_id,
            base_dir,
            targets,
            max_parallel: 0,
            mode: 0,
            preview_max_points: 0,
            preview_budget_ms: 0,
            no_reuse: false,
            inputs: &[],
            image_inputs: &[],
            profile_inputs: &[],
            params_json: None,
            isolate: &[],
            force: &[],
        }
    }

    /// 给顶层图参数传值：宿主从此传值，而不是改图 JSON。
    pub fn with_params_json(mut self, json: &'a str) -> Self {
        self.params_json = Some(json);
        self
    }
}

/// `lyflow_run` 是 core 内部类型，这边只当成不透明指针。
#[repr(C)]
pub struct RunOpaque {
    _private: [u8; 0],
}

#[derive(Debug, thiserror::Error)]
pub enum CoreError {
    #[error("加载 core 运行库失败: {0}")]
    Load(String),
    #[error("lyflow_core 里找不到符号 {0}（运行库版本与本程序不匹配）")]
    MissingSymbol(&'static str),
    #[error("core 版本不匹配: client={client}, ABI={abi}, engine={engine}")]
    VersionMismatch {
        client: &'static str,
        abi: String,
        engine: String,
    },
    #[error("core 返回了空指针（内存分配失败）")]
    NullReturn,
    #[error("core 返回的不是合法 UTF-8: {0}")]
    NotUtf8(#[from] std::str::Utf8Error),
    #[error("参数里有 NUL 字节: {0}")]
    NulInArgument(#[from] std::ffi::NulError),
    #[error("core 没有该结果（节点没跑完，或该输出不是点云）")]
    NoSuchOutput,
    #[error("core 操作失败: {0}")]
    Operation(String),
    /// core 拒绝了这次请求，文本是 core 给出的原因（落盘缓存目录、写出结果）。
    #[error("{0}")]
    Rejected(String),
    /// 导入或迁移没过，文本是 core 给出的诊断数组（'[' 开头）。
    #[error("{0}")]
    Diagnostics(String),
    #[error("算子描述自检有 {} 条问题：\n  - {}", .0.len(), .0.join("\n  - "))]
    SelfCheck(Vec<String>),
    #[error("manifest 不是合法 JSON: {0}")]
    InvalidManifest(serde_json::Error),
}

/// 函数表的签名，与 `c_api.h` 的导出一一对应。
type FnVersion = unsafe extern "C" fn() -> *const c_char;
type FnJson = unsafe extern "C" fn() -> *mut c_char;
type FnPythonConfigure = unsafe extern "C" fn(*const c_char) -> *mut c_char;
type FnStringFree = unsafe extern "C" fn(*mut c_char);
type FnValidate = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut c_char;
type FnValidateParams =
    unsafe extern "C" fn(*const c_char, *const c_char, *const c_char) -> *mut c_char;
type FnPlan =
    unsafe extern "C" fn(*const c_char, *const c_char, *const *const c_char, usize) -> *mut c_char;
type FnPlanParams = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const *const c_char,
    usize,
    *const c_char,
) -> *mut c_char;
type FnVoid = unsafe extern "C" fn();
type FnRunStart = unsafe extern "C" fn(
    *const c_char,
    *const RunOptionsRaw,
    Option<EventCb>,
    *mut c_void,
) -> *mut RunOpaque;
type FnRunOp = unsafe extern "C" fn(*mut RunOpaque);
type FnOutputCloud = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    u32,
    *mut CloudViewRaw,
) -> c_int;
type FnCloudViewFree = unsafe extern "C" fn(*mut CloudViewRaw);
type FnOutputTensor = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    u64,
    u32,
    *mut TensorViewRaw,
) -> c_int;
type FnTensorViewFree = unsafe extern "C" fn(*mut TensorViewRaw);
type FnOutputIndices = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    u64,
    u32,
    *mut IndicesViewRaw,
) -> c_int;
type FnIndicesViewFree = unsafe extern "C" fn(*mut IndicesViewRaw);
type FnOutputImage = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    u32,
    u32,
    u32,
    *mut ImageViewRaw,
) -> c_int;
type FnImageViewFree = unsafe extern "C" fn(*mut ImageViewRaw);
type FnOutputInfo = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut c_char;
type FnRunOutputs = unsafe extern "C" fn(*const c_char) -> *mut c_char;
type FnRunSummary = unsafe extern "C" fn(*const c_char) -> *mut c_char;
type FnImport = unsafe extern "C" fn(*const c_char, *const c_char, *const c_char) -> *mut c_char;
type FnMigrate = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut c_char;
type FnSetLibraryDirs = unsafe extern "C" fn(*const *const c_char, usize) -> *mut c_char;
type FnLibraryCount = unsafe extern "C" fn() -> usize;
type FnLibraryDefinition = unsafe extern "C" fn(*const c_char) -> *mut c_char;
type FnCacheSetDir = unsafe extern "C" fn(*const c_char, *const c_char) -> *mut c_char;
type FnCacheEvict = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const *const c_char,
    usize,
    c_int,
    *const c_char,
) -> *mut c_char;
type FnPlanInputs = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const *const c_char,
    usize,
    *const c_char,
    *const RunInputRaw,
    usize,
    *const RunImageInputRaw,
    usize,
) -> *mut c_char;
type FnCacheEvictInputs = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const *const c_char,
    usize,
    c_int,
    *const c_char,
    *const RunInputRaw,
    usize,
    *const RunImageInputRaw,
    usize,
) -> *mut c_char;
type FnOutputSave = unsafe extern "C" fn(
    *const c_char,
    *const c_char,
    *const c_char,
    *const c_char,
    *const c_char,
) -> *mut c_char;

/// 加载好的 core，外加一张函数表。存的是裸函数指针而不是借用 `Library` 的
/// `Symbol<'a>`（自引用结构难写对），由 `Arc<Core>` 保证 lib 活得比调用久。
pub struct Core {
    // 顺序有意义：把 lib 放最后，让「DLL 先于函数指针卸载」在类型层面不可能发生。
    version: FnVersion,
    abi_version: FnVersion,
    source_revision: FnVersion,
    manifest_json: FnJson,
    manifest_problems: FnJson,
    string_free: FnStringFree,
    validate: FnValidate,
    validate_params: FnValidateParams,
    plan: FnPlan,
    plan_params: FnPlanParams,
    effective_params: FnValidate,
    cache_clear: FnVoid,
    cache_evict: FnCacheEvict,
    cache_stats: FnJson,
    run_start: FnRunStart,
    run_cancel: FnRunOp,
    run_join: FnRunOp,
    run_free: FnRunOp,
    output_cloud: FnOutputCloud,
    cloud_view_free: FnCloudViewFree,
    output_tensor: FnOutputTensor,
    tensor_view_free: FnTensorViewFree,
    output_indices: FnOutputIndices,
    indices_view_free: FnIndicesViewFree,
    output_image: FnOutputImage,
    image_view_free: FnImageViewFree,
    output_info: FnOutputInfo,
    run_outputs: FnRunOutputs,
    run_summary: FnRunSummary,
    import: FnImport,
    output_save: FnOutputSave,
    set_library_dirs: FnSetLibraryDirs,
    library_count: FnLibraryCount,
    library_definition: FnLibraryDefinition,
    cache_set_dir: FnCacheSetDir,
    plan_inputs: FnPlanInputs,
    cache_evict_inputs: FnCacheEvictInputs,
    configure_python: FnPythonConfigure,
    python_status: FnJson,
    refresh_python: FnJson,
    migrate: FnMigrate,
    frames: frames::Functions,
    profiles: profiles::Functions,
    _lib: Library,
}

// SAFETY: Core 里只有函数指针和持有 DLL 的 Library，本身没有可变状态；core 侧的每个入口
// 自己加锁（结果仓有 mutex，Run 有 atomic），C ABI 允许从任意线程调用。
unsafe impl Send for Core {}
// SAFETY: 同上：&Core 只能读函数指针、调用线程安全的导出。
unsafe impl Sync for Core {}

/// 取一个导出函数。C ABI 的每个导出都是必需的：缺了就是运行库与本客户端不匹配，加载失败。
///
/// # Safety
/// `T` 必须是该导出在 `c_api.h` 里的函数签名。
pub(crate) unsafe fn symbol<T: Copy>(lib: &Library, name: &'static str) -> Result<T, CoreError> {
    // SAFETY: 签名由调用方保证；函数指针的有效期由持有 `lib` 的 Core 保证。
    unsafe { lib.get::<T>(name.as_bytes()) }
        .map(|s| *s)
        .map_err(|_| CoreError::MissingSymbol(name))
}

/// Windows 仅从 DLL 所在目录解析非系统运行依赖。
#[cfg(windows)]
fn open_library(path: &Path) -> Result<Library, libloading::Error> {
    use libloading::os::windows::{
        LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR, LOAD_LIBRARY_SEARCH_SYSTEM32, Library as WinLibrary,
    };
    let abs = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    };
    // SAFETY: 加载 DLL 会运行它的初始化代码；这里加载的是宿主指定的 lyflow core，
    // 它的 DllMain 只做 C++ 静态初始化，不依赖调用方的状态。
    unsafe {
        WinLibrary::load_with_flags(
            &abs,
            LOAD_LIBRARY_SEARCH_DLL_LOAD_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
        )
    }
    .map(Library::from)
}

#[cfg(not(windows))]
fn open_library(path: &Path) -> Result<Library, libloading::Error> {
    // SAFETY: 加载共享库会运行它的初始化代码；这里加载的是宿主指定的 lyflow core，
    // 它的初始化只做 C++ 静态初始化，不依赖调用方的状态。
    unsafe { Library::new(path) }
}

impl Core {
    /// 按给定路径加载 core DLL。宿主自己决定这个路径（install 布局的 `bin/`）。
    pub fn load_from(path: &Path) -> Result<Self, CoreError> {
        let lib = open_library(path)
            .map_err(|e| CoreError::Load(format!("{} —— {e}", path.display())))?;

        // SAFETY: 两个版本导出在 c_api.h 里都是 `const char* (void)`，与 FnVersion 一致。
        let abi_version: FnVersion = unsafe { symbol(&lib, "lyflow_abi_version_string")? };
        // SAFETY: 同上。
        let version: FnVersion = unsafe { symbol(&lib, "lyflow_version")? };
        let read_version = |function: FnVersion| -> Result<String, CoreError> {
            // SAFETY: 版本导出无参数、返回静态字符串或 null，`lib` 在这里还活着。
            match unsafe { static_cstr(function()) } {
                Some(text) => Ok(text.to_str()?.to_owned()),
                None => Ok("<null>".to_owned()),
            }
        };
        let abi = read_version(abi_version)?;
        let engine = read_version(version)?;
        if !abi_compatible(&abi) || !abi_compatible(&engine) {
            return Err(CoreError::VersionMismatch {
                client: ABI_VERSION,
                abi,
                engine,
            });
        }

        // SAFETY: 每个字段的函数指针类型与 c_api.h 中同名导出的签名一致。
        Ok(unsafe {
            Core {
                version,
                abi_version,
                source_revision: symbol(&lib, "lyflow_source_revision")?,
                manifest_json: symbol(&lib, "lyflow_manifest_json")?,
                manifest_problems: symbol(&lib, "lyflow_manifest_problems")?,
                string_free: symbol(&lib, "lyflow_string_free")?,
                validate: symbol(&lib, "lyflow_validate")?,
                validate_params: symbol(&lib, "lyflow_validate_params")?,
                plan: symbol(&lib, "lyflow_plan")?,
                plan_params: symbol(&lib, "lyflow_plan_params")?,
                // 与 validate 同签名（graph_json, base_dir）→ JSON 文本。
                effective_params: symbol(&lib, "lyflow_effective_params")?,
                cache_clear: symbol(&lib, "lyflow_cache_clear")?,
                cache_evict: symbol(&lib, "lyflow_cache_evict")?,
                cache_stats: symbol(&lib, "lyflow_cache_stats")?,
                run_start: symbol(&lib, "lyflow_run_start")?,
                run_cancel: symbol(&lib, "lyflow_run_cancel")?,
                run_join: symbol(&lib, "lyflow_run_join")?,
                run_free: symbol(&lib, "lyflow_run_free")?,
                output_cloud: symbol(&lib, "lyflow_output_cloud")?,
                cloud_view_free: symbol(&lib, "lyflow_cloud_view_free")?,
                output_tensor: symbol(&lib, "lyflow_output_tensor")?,
                tensor_view_free: symbol(&lib, "lyflow_tensor_view_free")?,
                output_indices: symbol(&lib, "lyflow_output_indices")?,
                indices_view_free: symbol(&lib, "lyflow_indices_view_free")?,
                output_image: symbol(&lib, "lyflow_output_image")?,
                image_view_free: symbol(&lib, "lyflow_image_view_free")?,
                output_info: symbol(&lib, "lyflow_output_info")?,
                run_outputs: symbol(&lib, "lyflow_run_outputs")?,
                run_summary: symbol(&lib, "lyflow_run_summary")?,
                import: symbol(&lib, "lyflow_import")?,
                output_save: symbol(&lib, "lyflow_output_save")?,
                set_library_dirs: symbol(&lib, "lyflow_set_library_dirs")?,
                library_count: symbol(&lib, "lyflow_library_count")?,
                library_definition: symbol(&lib, "lyflow_library_definition")?,
                cache_set_dir: symbol(&lib, "lyflow_cache_set_dir")?,
                plan_inputs: symbol(&lib, "lyflow_plan_inputs")?,
                cache_evict_inputs: symbol(&lib, "lyflow_cache_evict_inputs")?,
                configure_python: symbol(&lib, "lyflow_configure_python")?,
                python_status: symbol(&lib, "lyflow_python_status")?,
                refresh_python: symbol(&lib, "lyflow_refresh_python")?,
                migrate: symbol(&lib, "lyflow_migrate")?,
                frames: frames::Functions::load(&lib)?,
                profiles: profiles::Functions::load(&lib)?,
                _lib: lib,
            }
        })
    }

    /// 接管 core 返回的堆字符串：拷一份，再用 core 自己的 free 还回去。
    /// 必须用 lyflow_string_free —— 跨 DLL 边界时分配器不是同一个。
    ///
    /// # Safety
    /// `ptr` 为 null，或是本 core 刚返回、尚未释放、该由 lyflow_string_free 释放的 NUL 结尾字符串。
    unsafe fn take_owned(&self, ptr: *mut c_char) -> Result<String, CoreError> {
        if ptr.is_null() {
            return Err(CoreError::NullReturn);
        }
        // SAFETY: 按本函数的约定 ptr 是有效的 NUL 结尾字符串；先拷贝再交还给 core 的 free，此后不再使用。
        let result = unsafe {
            let result = CStr::from_ptr(ptr).to_str().map(str::to_owned);
            (self.string_free)(ptr);
            result
        };
        Ok(result?)
    }

    /// core 的状态字符串：空串是成功，其余是失败原因，用 `fail` 包成错误。
    ///
    /// # Safety
    /// 同 [`Core::take_owned`]。
    unsafe fn take_status(
        &self,
        ptr: *mut c_char,
        fail: fn(String) -> CoreError,
    ) -> Result<(), CoreError> {
        // SAFETY: 按本函数的约定。
        let text = unsafe { self.take_owned(ptr) }?;
        if text.is_empty() {
            Ok(())
        } else {
            Err(fail(text))
        }
    }

    pub fn version(&self) -> String {
        // SAFETY: lyflow_version 无参数，返回 DLL 里的静态字符串；DLL 由 self 持有。
        unsafe { static_cstr((self.version)()) }
            .map(|c| c.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    pub fn abi_version(&self) -> String {
        // SAFETY: lyflow_abi_version_string 无参数，返回 DLL 里的静态字符串；DLL 由 self 持有。
        unsafe { static_cstr((self.abi_version)()) }
            .map(|c| c.to_string_lossy().into_owned())
            .unwrap_or_default()
    }

    pub fn source_revision(&self) -> String {
        // SAFETY: lyflow_source_revision 无参数，返回 DLL 里的静态字符串或 null；DLL 由 self 持有。
        unsafe { static_cstr((self.source_revision)()) }
            .and_then(|c| c.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    }

    pub fn manifest_json(&self) -> Result<String, CoreError> {
        // SAFETY: 无参数导出，返回该由 lyflow_string_free 释放的字符串。
        unsafe { self.take_owned((self.manifest_json)()) }
    }

    pub fn manifest_problems(&self) -> Result<Vec<String>, CoreError> {
        // SAFETY: 无参数导出，返回该由 lyflow_string_free 释放的字符串。
        let raw = unsafe { self.take_owned((self.manifest_problems)()) }?;
        Ok(raw.lines().map(str::to_owned).collect())
    }

    /// 只校验不执行。返回诊断 JSON 数组的文本。
    pub fn validate(&self, graph_json: &str, base_dir: &str) -> Result<String, CoreError> {
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        // SAFETY: 两个参数都是活到调用返回的 NUL 结尾字符串；core 在调用内读完。
        unsafe { self.take_owned((self.validate)(g.as_ptr(), b.as_ptr())) }
    }

    /// 同 [`Core::validate`]，另带顶层图参数的取值（`params_json`，与 [`RunSpec::params_json`]
    /// 同义；None = 全用 default）。编辑器校验的是「default + 当前配方」合成的那一组。
    pub fn validate_with_params(
        &self,
        graph_json: &str,
        base_dir: &str,
        params_json: Option<&str>,
    ) -> Result<String, CoreError> {
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        // SAFETY: 参数都是活到调用返回的 NUL 结尾字符串，没有取值时给 null；core 在调用内读完。
        unsafe { self.take_owned((self.validate_params)(g.as_ptr(), b.as_ptr(), opt_ptr(&p))) }
    }

    /// 编译一次，报告每节点的 cacheKey 与是否已缓存（ADR-0007）。
    pub fn plan(
        &self,
        graph_json: &str,
        base_dir: &str,
        targets: &[String],
    ) -> Result<String, CoreError> {
        self.plan_with_params(graph_json, base_dir, targets, None)
    }

    /// 同 [`Core::plan`]，另带顶层图参数的取值：cacheKey 与 cached 反映的是这一组。
    pub fn plan_with_params(
        &self,
        graph_json: &str,
        base_dir: &str,
        targets: &[String],
        params_json: Option<&str>,
    ) -> Result<String, CoreError> {
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let t = CStringArray::new(targets)?;
        // SAFETY: 字符串与指针数组都活到调用返回，数组为空时给 null/0；core 在调用内读完。
        unsafe {
            match params_json.map(CString::new).transpose()? {
                // 不带取值就是老入口的语义，直接调它
                None => self.take_owned((self.plan)(g.as_ptr(), b.as_ptr(), t.as_ptr(), t.len())),
                Some(p) => self.take_owned((self.plan_params)(
                    g.as_ptr(),
                    b.as_ptr(),
                    t.as_ptr(),
                    t.len(),
                    p.as_ptr(),
                )),
            }
        }
    }

    /// 每节点每参数的生效值与来源。合并默认值这件事只在 core 做一次 ——
    /// 在这里重算一遍，迟早与执行器真正用的那份漂开。
    pub fn effective_params(&self, graph_json: &str, base_dir: &str) -> Result<String, CoreError> {
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        // SAFETY: 两个参数都是活到调用返回的 NUL 结尾字符串。
        unsafe { self.take_owned((self.effective_params)(g.as_ptr(), b.as_ptr())) }
    }

    pub fn cache_clear(&self) {
        // SAFETY: 无参数导出；core 自己给结果仓加锁。
        unsafe { (self.cache_clear)() };
    }

    /// 按「图 + 节点」清缓存。返回 `{ removed, skippedPinned, nodes }` 的 JSON 文本；
    /// 图校验不过时是诊断数组（'[' 开头），与 `plan` 同一套区分办法。节点 id 语义同 targets。
    pub fn cache_evict(
        &self,
        graph_json: &str,
        base_dir: &str,
        node_ids: &[String],
        include_downstream: bool,
        params_json: Option<&str>,
    ) -> Result<String, CoreError> {
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        let nodes = CStringArray::new(node_ids)?;
        // SAFETY: 字符串与指针数组都活到调用返回，空的给 null/0；core 在调用内读完。
        unsafe {
            self.take_owned((self.cache_evict)(
                g.as_ptr(),
                b.as_ptr(),
                nodes.as_ptr(),
                nodes.len(),
                c_int::from(include_downstream),
                opt_ptr(&p),
            ))
        }
    }

    /// 同 [`Core::plan_with_params`]，另带运行时注入。注入的数据进 cacheKey（ADR-0017），
    /// 「注入点云再跑」之后要给那次运行的**同一份** `inputs` / `image_inputs`，cacheKey 与 cached
    /// 才对得上；两者都空时就是 `plan_with_params`。
    pub fn plan_with_inputs(
        &self,
        graph_json: &str,
        base_dir: &str,
        targets: &[String],
        params_json: Option<&str>,
        inputs: &[RunInput],
        image_inputs: &[RunImageInput],
    ) -> Result<String, CoreError> {
        let raw = RawInputs::new(inputs, image_inputs)?;
        if raw.is_empty() {
            return self.plan_with_params(graph_json, base_dir, targets, params_json);
        }
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        let t = CStringArray::new(targets)?;
        // SAFETY: 字符串、指针数组与注入缓冲（RawInputs 借着调用方的数据）都活到调用返回；core 在调用内拷走。
        unsafe {
            self.take_owned((self.plan_inputs)(
                g.as_ptr(),
                b.as_ptr(),
                t.as_ptr(),
                t.len(),
                opt_ptr(&p),
                ptr_or_null(&raw.clouds),
                raw.clouds.len(),
                ptr_or_null(&raw.images),
                raw.images.len(),
            ))
        }
    }

    /// 同 [`Core::cache_evict`]，另带运行时注入，规则同 [`Core::plan_with_inputs`]：
    /// 「注入再跑」的结果只有给同一份注入才清得掉。两者都空时就是 `cache_evict`。
    #[expect(clippy::too_many_arguments, reason = "参数与 C ABI 导出逐一对应")]
    pub fn cache_evict_with_inputs(
        &self,
        graph_json: &str,
        base_dir: &str,
        node_ids: &[String],
        include_downstream: bool,
        params_json: Option<&str>,
        inputs: &[RunInput],
        image_inputs: &[RunImageInput],
    ) -> Result<String, CoreError> {
        let raw = RawInputs::new(inputs, image_inputs)?;
        if raw.is_empty() {
            return self.cache_evict(
                graph_json,
                base_dir,
                node_ids,
                include_downstream,
                params_json,
            );
        }
        let g = CString::new(graph_json)?;
        let b = CString::new(base_dir)?;
        let p = params_json.map(CString::new).transpose()?;
        let nodes = CStringArray::new(node_ids)?;
        // SAFETY: 字符串、指针数组与注入缓冲都活到调用返回；core 在调用内拷走。
        unsafe {
            self.take_owned((self.cache_evict_inputs)(
                g.as_ptr(),
                b.as_ptr(),
                nodes.as_ptr(),
                nodes.len(),
                c_int::from(include_downstream),
                opt_ptr(&p),
                ptr_or_null(&raw.clouds),
                raw.clouds.len(),
                ptr_or_null(&raw.images),
                raw.images.len(),
            ))
        }
    }

    pub fn cache_stats(&self) -> Result<String, CoreError> {
        // SAFETY: 无参数导出，返回该由 lyflow_string_free 释放的字符串。
        unsafe { self.take_owned((self.cache_stats)()) }
    }

    /// 加载之后立刻验一遍契约。坏的一代绝不能顶掉好的那一代（ADR-0009）。
    /// 启动自检：算子描述干净、manifest 是合法 JSON。宿主该在加载后立刻调它。
    pub fn self_check(&self) -> Result<(), CoreError> {
        let problems = self.manifest_problems()?;
        if !problems.is_empty() {
            return Err(CoreError::SelfCheck(problems));
        }
        let raw = self.manifest_json()?;
        serde_json::from_str::<serde_json::Value>(&raw).map_err(CoreError::InvalidManifest)?;
        Ok(())
    }

    /// 重扫库算子目录（ADR-0010）。返回问题列表，空 = 干净。
    /// 调用方必须先放掉所有 RunHandle：它会重建注册表。
    pub fn set_library_dirs(&self, dirs: &[String]) -> Result<Vec<String>, CoreError> {
        let dirs = CStringArray::new(dirs)?;
        // SAFETY: 指针数组与它指向的字符串活到调用返回，空的给 null/0；core 在调用内读完。
        let raw = unsafe { self.take_owned((self.set_library_dirs)(dirs.as_ptr(), dirs.len())) }?;
        Ok(raw.lines().map(str::to_owned).collect())
    }

    pub fn library_count(&self) -> usize {
        // SAFETY: 无参数导出，只读注册表计数。
        unsafe { (self.library_count)() }
    }

    pub fn configure_python(&self, config_json: &str) -> Result<String, CoreError> {
        let config = CString::new(config_json)?;
        // SAFETY: 参数是活到调用返回的 NUL 结尾字符串。
        unsafe { self.take_owned((self.configure_python)(config.as_ptr())) }
    }

    pub fn python_status(&self) -> Result<String, CoreError> {
        // SAFETY: 无参数导出，返回该由 lyflow_string_free 释放的字符串。
        unsafe { self.take_owned((self.python_status)()) }
    }

    pub fn refresh_python(&self) -> Result<String, CoreError> {
        // SAFETY: 无参数导出，返回该由 lyflow_string_free 释放的字符串。
        unsafe { self.take_owned((self.refresh_python)()) }
    }

    /// 落盘缓存放在 `<dir>/<build_identity>/` 下，`dir` 空串 = 关。
    /// `build_identity` 使用产品版本与明确源码修订；源码修订为空时不能启用跨进程缓存。
    pub fn cache_set_dir(&self, dir: &str, build_identity: &str) -> Result<(), CoreError> {
        let d = CString::new(dir)?;
        let identity = CString::new(build_identity)?;
        // SAFETY: 两个参数都是活到调用返回的 NUL 结尾字符串。
        unsafe {
            self.take_status(
                (self.cache_set_dir)(d.as_ptr(), identity.as_ptr()),
                CoreError::Rejected,
            )
        }
    }

    /// 库算子 `lib.<id>` 的定义：库文件原样去掉 `id`，形状同图文档里的 `subgraphs.<id>`。
    /// 找不到返回 None。
    pub fn library_definition(&self, op_id: &str) -> Result<Option<String>, CoreError> {
        let id = CString::new(op_id)?;
        // SAFETY: 参数是活到调用返回的 NUL 结尾字符串。
        let raw = unsafe { self.take_owned((self.library_definition)(id.as_ptr())) }?;
        Ok(if raw.is_empty() { None } else { Some(raw) })
    }

    /// 把某个输出整份写盘。core 拒绝时是 [`CoreError::Rejected`]，带一句人话的原因。
    pub fn output_save(
        &self,
        run_id: &str,
        node_id: &str,
        port: &str,
        path: &str,
        format: &str,
    ) -> Result<(), CoreError> {
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        let p = CString::new(port)?;
        let f = CString::new(path)?;
        let fmt = CString::new(format)?;
        // SAFETY: 五个参数都是活到调用返回的 NUL 结尾字符串。
        unsafe {
            self.take_status(
                (self.output_save)(r.as_ptr(), n.as_ptr(), p.as_ptr(), f.as_ptr(), fmt.as_ptr()),
                CoreError::Rejected,
            )
        }
    }

    pub fn output_info(&self, run_id: &str, node_id: &str) -> Result<String, CoreError> {
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        // SAFETY: 两个参数都是活到调用返回的 NUL 结尾字符串。
        unsafe { self.take_owned((self.output_info)(r.as_ptr(), n.as_ptr())) }
    }

    /// 图级命名输出（ADR-0017）。返回 `{ 名字: { node, port, type, ... } }` 的 JSON 文本。
    pub fn run_outputs(&self, run_id: &str) -> Result<String, CoreError> {
        let r = CString::new(run_id)?;
        // SAFETY: 参数是活到调用返回的 NUL 结尾字符串。
        unsafe { self.take_owned((self.run_outputs)(r.as_ptr())) }
    }

    /// 一次运行的 run summary（ADR-0022）。返回
    /// `{ runId, status, durationMs, nodes, outputs, decisions, contractViolations }`。
    /// run 结束之前 core 返回 NULL，这里变成 `Ok(None)` —— 不是错误，只是还没有。
    pub fn run_summary(&self, run_id: &str) -> Result<Option<String>, CoreError> {
        let r = CString::new(run_id)?;
        // SAFETY: 参数是活到调用返回的 NUL 结尾字符串。
        let raw = unsafe { (self.run_summary)(r.as_ptr()) };
        if raw.is_null() {
            return Ok(None);
        }
        // SAFETY: raw 非空，是 core 刚返回、该由 lyflow_string_free 释放的字符串。
        unsafe { self.take_owned(raw) }.map(Some)
    }

    /// 走注册好的导入器把一段文本变成图。导入不过时是 [`CoreError::Diagnostics`]。
    pub fn import(&self, kind: &str, text: &str, base_dir: &str) -> Result<String, CoreError> {
        let k = CString::new(kind)?;
        let t = CString::new(text)?;
        let b = CString::new(base_dir)?;
        // SAFETY: 三个参数都是活到调用返回的 NUL 结尾字符串。
        let raw = unsafe { self.take_owned((self.import)(k.as_ptr(), t.as_ptr(), b.as_ptr())) }?;
        graph_or_diagnostics(raw)
    }

    /// 离线图迁移。`request_json` 为 None 时用图自身的 `contractUpgrade`。成功是迁移后的
    /// GraphDoc，迁移不过时是 [`CoreError::Diagnostics`]。
    pub fn migrate(
        &self,
        graph_json: &str,
        request_json: Option<&str>,
    ) -> Result<String, CoreError> {
        let graph = CString::new(graph_json)?;
        let request = request_json.map(CString::new).transpose()?;
        // SAFETY: 图是活到调用返回的 NUL 结尾字符串，请求为 None 时给 null。
        let raw = unsafe { self.take_owned((self.migrate)(graph.as_ptr(), opt_ptr(&request))) }?;
        graph_or_diagnostics(raw)
    }

    /// 取某节点某端口的点云预览。返回的 `CloudView` 在 Drop 里还给 core。
    pub fn output_cloud(
        self: &Arc<Self>,
        run_id: &str,
        node_id: &str,
        port: &str,
        max_points: u32,
    ) -> Result<CloudView, CoreError> {
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        let p = CString::new(port)?;
        // SAFETY: CloudViewRaw 是 #[repr(C)] 的整数、浮点与裸指针，全零就是 c_api.h 约定的空视图。
        let mut raw: CloudViewRaw = unsafe { std::mem::zeroed() };
        // SAFETY: 字符串活到调用返回；raw 是本函数里的出参，core 只在返回 0 时填好它。
        let rc = unsafe {
            (self.output_cloud)(r.as_ptr(), n.as_ptr(), p.as_ptr(), max_points, &mut raw)
        };
        if rc != 0 {
            return Err(CoreError::NoSuchOutput);
        }
        Ok(CloudView {
            raw,
            core: Arc::clone(self),
        })
    }

    pub fn output_tensor(
        self: &Arc<Self>,
        run_id: &str,
        node_id: &str,
        port: &str,
        offset: u64,
        count: u32,
    ) -> Result<TensorView, CoreError> {
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        let p = CString::new(port)?;
        // SAFETY: TensorViewRaw 是 #[repr(C)] 的整数与裸指针，全零就是空视图。
        let mut raw: TensorViewRaw = unsafe { std::mem::zeroed() };
        // SAFETY: 字符串活到调用返回；raw 是本函数里的出参，core 只在返回 0 时填好它。
        let rc = unsafe {
            (self.output_tensor)(r.as_ptr(), n.as_ptr(), p.as_ptr(), offset, count, &mut raw)
        };
        if rc != 0 {
            return Err(CoreError::NoSuchOutput);
        }
        Ok(TensorView {
            raw,
            core: Arc::clone(self),
        })
    }

    pub fn output_indices(
        self: &Arc<Self>,
        run_id: &str,
        node_id: &str,
        port: &str,
        offset: u64,
        count: u32,
    ) -> Result<IndicesView, CoreError> {
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        let p = CString::new(port)?;
        // SAFETY: IndicesViewRaw 是 #[repr(C)] 的整数与裸指针，全零就是空视图。
        let mut raw: IndicesViewRaw = unsafe { std::mem::zeroed() };
        // SAFETY: 字符串活到调用返回；raw 是本函数里的出参，core 只在返回 0 时填好它。
        let rc = unsafe {
            (self.output_indices)(r.as_ptr(), n.as_ptr(), p.as_ptr(), offset, count, &mut raw)
        };
        if rc != 0 {
            return Err(CoreError::NoSuchOutput);
        }
        Ok(IndicesView {
            raw,
            core: Arc::clone(self),
        })
    }

    /// 图像的第 `level` 级（0 = 原图、零拷贝；k = 2^k 倍块均值缩小），
    /// 从 `row_offset` 起取 `row_count` 行（0 = 到底）。
    pub fn output_image(
        self: &Arc<Self>,
        run_id: &str,
        node_id: &str,
        port: &str,
        level: u32,
        row_offset: u32,
        row_count: u32,
    ) -> Result<ImageView, CoreError> {
        let r = CString::new(run_id)?;
        let n = CString::new(node_id)?;
        let p = CString::new(port)?;
        // SAFETY: ImageViewRaw 是 #[repr(C)] 的整数与裸指针，全零就是空视图。
        let mut raw: ImageViewRaw = unsafe { std::mem::zeroed() };
        // SAFETY: 字符串活到调用返回；raw 是本函数里的出参，core 只在返回 0 时填好它。
        let rc = unsafe {
            (self.output_image)(
                r.as_ptr(),
                n.as_ptr(),
                p.as_ptr(),
                level,
                row_offset,
                row_count,
                &mut raw,
            )
        };
        if rc != 0 {
            return Err(CoreError::NoSuchOutput);
        }
        Ok(ImageView {
            raw,
            core: Arc::clone(self),
        })
    }
}

/// core 借出来的一段图像行，Drop 时还回去。level 0 直接指进结果仓。
pub struct ImageView {
    raw: ImageViewRaw,
    core: Arc<Core>,
}

impl ImageView {
    pub fn width(&self) -> u32 {
        self.raw.width
    }
    pub fn height(&self) -> u32 {
        self.raw.height
    }
    pub fn channels(&self) -> u32 {
        self.raw.channels
    }
    pub fn depth(&self) -> u32 {
        self.raw.depth
    }
    pub fn level(&self) -> u32 {
        self.raw.level
    }
    pub fn full_width(&self) -> u32 {
        self.raw.full_width
    }
    pub fn full_height(&self) -> u32 {
        self.raw.full_height
    }
    pub fn row_offset(&self) -> u32 {
        self.raw.row_offset
    }
    pub fn row_count(&self) -> u32 {
        self.raw.row_count
    }
    pub fn row_bytes(&self) -> u32 {
        self.raw.row_bytes
    }
    /// row_count * row_bytes 字节。
    pub fn pixels(&self) -> &[u8] {
        let len = self.raw.row_count as usize * self.raw.row_bytes as usize;
        // SAFETY: core 交出的像素缓冲至少 row_count × row_bytes 字节，视图持有它直到 Drop 还回去。
        unsafe { borrowed_slice(self.raw.pixels, len) }
    }

    /// 借一段调用方的内存当 ImageView 用，不走 core —— 给宿主测自己的编码路径。
    ///
    /// # Safety
    ///
    /// 视图只记下 `pixels` 的裸指针，不带生命周期：视图（以及从它取出的切片）在用的期间，
    /// `pixels` 必须一直活着、不被改动。行数按 `pixels.len() / 每行字节数` 算，不满一行的尾巴不算。
    #[cfg(any(test, feature = "test-util"))]
    #[expect(
        clippy::too_many_arguments,
        reason = "参数与 ImageViewRaw 的字段逐一对应"
    )]
    pub unsafe fn borrowed(
        core: Arc<Core>,
        width: u32,
        height: u32,
        channels: u32,
        depth: u32,
        level: u32,
        full: (u32, u32),
        row_offset: u32,
        pixels: &[u8],
    ) -> Self {
        let row_bytes = width * channels * depth;
        ImageView {
            raw: ImageViewRaw {
                width,
                height,
                channels,
                depth,
                level,
                full_width: full.0,
                full_height: full.1,
                row_offset,
                row_count: (pixels.len() as u32).checked_div(row_bytes).unwrap_or(0),
                row_bytes,
                pixels: pixels.as_ptr(),
                handle: std::ptr::null_mut(),
            },
            core,
        }
    }
}

impl Drop for ImageView {
    fn drop(&mut self) {
        // SAFETY: raw 是 lyflow_output_image 填好的视图（或 handle 为 null 的借用视图，core 对它什么都不做），只还一次。
        unsafe { (self.core.image_view_free)(&mut self.raw) };
    }
}

/// core 借出来的点云缓冲，Drop 时还回去。桥接层里唯一持有 C++ 指针一段时间的地方，
/// 所以包成 RAII —— 点云动辄几十兆，忘了 free 几次内存就没了。
pub struct CloudView {
    raw: CloudViewRaw,
    core: Arc<Core>,
}

impl CloudView {
    pub fn point_count(&self) -> u32 {
        self.raw.point_count
    }
    pub fn total_points(&self) -> u32 {
        self.raw.total_points
    }
    pub fn flags(&self) -> u32 {
        self.raw.flags
    }
    pub fn bounds(&self) -> [f32; 6] {
        self.raw.bounds
    }
    pub fn has_intensity(&self) -> bool {
        self.raw.flags & CLOUD_HAS_INTENSITY != 0 && !self.raw.intensity.is_null()
    }
    /// 视图里一列数据：每点 `width` 个值。flag 没置位的通道给空切片。
    ///
    /// # Safety
    /// `data` 是本视图 raw 里的一列，core 交出的长度为 point_count × width。
    unsafe fn column<T>(&self, present: bool, data: *const T, width: usize) -> &[T] {
        if !present {
            return &[];
        }
        // SAFETY: 按本函数的约定；视图持有缓冲直到 Drop 还给 core。
        unsafe { borrowed_slice(data, self.raw.point_count as usize * width) }
    }
    pub fn xyz(&self) -> &[f32] {
        // SAFETY: xyz 是 core 填好的列，每点 3 个 f32。
        unsafe { self.column(true, self.raw.xyz, 3) }
    }
    pub fn intensity(&self) -> &[f32] {
        // SAFETY: intensity 在 flag 置位时是每点 1 个 f32 的列。
        unsafe { self.column(self.has_intensity(), self.raw.intensity, 1) }
    }
    pub fn has_normals(&self) -> bool {
        self.raw.flags & CLOUD_HAS_NORMALS != 0 && !self.raw.normals.is_null()
    }
    pub fn normals(&self) -> &[f32] {
        // SAFETY: normals 在 flag 置位时是每点 3 个 f32 的列。
        unsafe { self.column(self.has_normals(), self.raw.normals, 3) }
    }
    pub fn has_rgb(&self) -> bool {
        self.raw.flags & CLOUD_HAS_RGB != 0 && !self.raw.rgb.is_null()
    }
    /// 3 * point_count 个 0..255。
    pub fn rgb(&self) -> &[u8] {
        // SAFETY: rgb 在 flag 置位时是每点 3 个 u8 的列。
        unsafe { self.column(self.has_rgb(), self.raw.rgb, 3) }
    }
}

impl Drop for CloudView {
    fn drop(&mut self) {
        // SAFETY: raw 是 lyflow_output_cloud 填好的视图，只还一次。
        unsafe { (self.core.cloud_view_free)(&mut self.raw) };
    }
}

pub struct TensorView {
    raw: TensorViewRaw,
    core: Arc<Core>,
}

impl TensorView {
    pub fn rank(&self) -> u32 {
        self.raw.rank
    }
    pub fn count(&self) -> u32 {
        self.raw.count
    }
    pub fn offset(&self) -> u64 {
        self.raw.offset
    }
    pub fn total(&self) -> u64 {
        self.raw.total
    }
    pub fn shape(&self) -> &[i64] {
        // SAFETY: shape 有 rank 个 i64，视图持有它直到 Drop 还给 core。
        unsafe { borrowed_slice(self.raw.shape, self.raw.rank as usize) }
    }
    pub fn data(&self) -> &[f32] {
        // SAFETY: data 有 count 个 f32，视图持有它直到 Drop 还给 core。
        unsafe { borrowed_slice(self.raw.data, self.raw.count as usize) }
    }

    /// 借一段调用方的内存当 TensorView 用，不走 core —— 给宿主测自己的编码路径。
    /// 挂在 `test-util` 后面：它绕过了 core 的所有权约定，不该出现在生产构建里。
    ///
    /// # Safety
    ///
    /// 视图只记下 `shape` 与 `data` 的裸指针，不带生命周期：视图在用的期间，两者必须一直活着、不被改动。
    #[cfg(any(test, feature = "test-util"))]
    pub unsafe fn borrowed(
        core: Arc<Core>,
        offset: u64,
        total: u64,
        shape: &[i64],
        data: &[f32],
    ) -> Self {
        TensorView {
            raw: TensorViewRaw {
                rank: shape.len() as u32,
                count: data.len() as u32,
                offset,
                total,
                shape: shape.as_ptr(),
                data: data.as_ptr(),
                handle: std::ptr::null_mut(),
            },
            core,
        }
    }
}

impl Drop for TensorView {
    fn drop(&mut self) {
        // SAFETY: raw 是 lyflow_output_tensor 填好的视图（或 handle 为 null 的借用视图，core 对它什么都不做），只还一次。
        unsafe { (self.core.tensor_view_free)(&mut self.raw) };
    }
}

pub struct IndicesView {
    raw: IndicesViewRaw,
    core: Arc<Core>,
}

impl IndicesView {
    pub fn count(&self) -> u32 {
        self.raw.count
    }
    pub fn total(&self) -> u32 {
        self.raw.total
    }
    pub fn source_cloud_id(&self) -> u64 {
        self.raw.source_cloud_id
    }
    pub fn values(&self) -> &[i32] {
        // SAFETY: values 有 count 个 i32，视图持有它直到 Drop 还给 core。
        unsafe { borrowed_slice(self.raw.values, self.raw.count as usize) }
    }
}

impl Drop for IndicesView {
    fn drop(&mut self) {
        // SAFETY: raw 是 lyflow_output_indices 填好的视图，只还一次。
        unsafe { (self.core.indices_view_free)(&mut self.raw) };
    }
}

// --------------------------------------------------------------------- RunHandle

/// 运行事件回调的唯一一份 C 入口。core 在工作线程上调它，几个节点并行时会同时调，
/// 直到 join 返回为止；每次给一条事件的 JSON 文本。
///
/// # Safety
/// `user` 是 [`RunHandle::start_inner`] 交给 core 的 `Box<F>`，`event_json` 是 core 在本次回调期间有效的
/// NUL 结尾字符串（或 null）。
unsafe extern "C" fn event_trampoline<F: Fn(&str) + Send + Sync>(
    event_json: *const c_char,
    user: *mut c_void,
) {
    if event_json.is_null() || user.is_null() {
        return;
    }
    // SAFETY: user 由 RunHandle 持有，join 返回后才释放，而 core 保证 join 之后不再回调；
    // F: Sync，所以并发的回调共享同一个 &F 是安全的。
    let callback = unsafe { &*user.cast::<F>() };
    // SAFETY: event_json 非空，在本次回调期间有效。
    let text = unsafe { CStr::from_ptr(event_json) }.to_string_lossy();
    // panic 展开穿过 C++ 栈帧是未定义行为；丢一条事件只会让订阅方的 seq 检查报一句。
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| callback(&text)));
}

/// 一次运行的句柄。C ABI 契约：start → (cancel)* → join → free，
/// join 返回后不再回调 —— 回调闭包因此由本结构体持有，Drop 里 join 完才释放。
pub struct RunHandle {
    handle: *mut RunOpaque,
    core: Arc<Core>,
    /// 回调闭包（`Box<F>` 的裸指针）。join 之后才允许 drop。
    user: *mut c_void,
    /// 用来释放 user 的函数。类型擦除，免得 RunHandle 变成泛型。
    drop_user: unsafe fn(*mut c_void),
    /// join 只能真正发生一次。用 Mutex 而不是 AtomicBool：第二个调用者必须
    /// 等第一个 join 返回，否则「join 返回后不再回调」对它不成立。
    joined: std::sync::Mutex<bool>,
    run_id: String,
    _frame: Option<Frame>,
}

// SAFETY: handle 是 core 的不透明 run，C ABI 允许从任意线程 cancel / join / free；
// user 是 F: Send + Sync 的闭包，最终在 Drop 所在线程释放。
unsafe impl Send for RunHandle {}
// SAFETY: 共享 &RunHandle 只能 cancel（core 侧的原子写）与 join（core 侧自己持锁，这一侧另有 Mutex<bool>
// 省掉重复进 FFI）；free 只在 Drop 里发生。
unsafe impl Sync for RunHandle {}

impl RunHandle {
    /// 启动一次运行。`on_event` 在 core 的工作线程上收到每条事件的 JSON 文本，几个节点并行时会同时调用，
    /// 直到 join 返回为止；它 panic 时那条事件被丢弃，不会穿过 C++ 栈帧。
    /// 事件里的非法 UTF-8 字节换成 U+FFFD 后照常送达。
    pub fn start_with<F>(core: Arc<Core>, spec: RunSpec<'_>, on_event: F) -> Result<Self, CoreError>
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        Self::start_inner(core, spec, on_event, None)
    }

    fn start_inner<F>(
        core: Arc<Core>,
        spec: RunSpec<'_>,
        on_event: F,
        frame: Option<(&Frame, &str)>,
    ) -> Result<Self, CoreError>
    where
        F: Fn(&str) + Send + Sync + 'static,
    {
        let frame_call = if let Some((frame, bindings)) = frame {
            if !Arc::ptr_eq(&core, frame.core()) {
                return Err(CoreError::Operation(
                    "frame belongs to a different Core".into(),
                ));
            }
            Some((core.frames.run_start, frame, CString::new(bindings)?))
        } else {
            None
        };
        let graph = CString::new(spec.graph_json)?;
        let rid = CString::new(spec.run_id)?;
        let base = CString::new(spec.base_dir)?;
        let targets = CStringArray::new(spec.targets)?;
        let isolate = CStringArray::new(spec.isolate)?;
        let force = CStringArray::new(spec.force)?;

        // node_id / port 的 CString 与点云缓冲都必须活到 run_start 返回：core 在里面拷贝。
        let raw_inputs =
            RawInputs::with_profiles(spec.inputs, spec.image_inputs, spec.profile_inputs)?;

        let params_c = spec.params_json.map(CString::new).transpose()?;
        let options = RunOptionsRaw {
            run_id: rid.as_ptr(),
            base_dir: base.as_ptr(),
            targets: targets.as_ptr(),
            target_count: targets.len(),
            max_parallel: spec.max_parallel,
            cache_budget_bytes: 0,
            mode: spec.mode,
            preview_max_points: spec.preview_max_points,
            preview_budget_ms: spec.preview_budget_ms,
            no_reuse: i32::from(spec.no_reuse),
            inputs: ptr_or_null(&raw_inputs.clouds),
            input_count: raw_inputs.clouds.len(),
            params_json: opt_ptr(&params_c),
            isolate: isolate.as_ptr(),
            isolate_count: isolate.len(),
            force: force.as_ptr(),
            force_count: force.len(),
            image_inputs: ptr_or_null(&raw_inputs.images),
            image_input_count: raw_inputs.images.len(),
            profile_inputs: ptr_or_null(&raw_inputs.profiles),
            profile_input_count: raw_inputs.profiles.len(),
        };

        let user_ptr = Box::into_raw(Box::new(on_event)).cast::<c_void>();
        /// # Safety
        /// `p` 来自上面的 `Box::into_raw`，类型为 `F`，且之后不再使用。
        unsafe fn drop_user<F>(p: *mut c_void) {
            // SAFETY: 按本函数的约定，这是那个 Box 唯一的一次释放。
            drop(unsafe { Box::from_raw(p.cast::<F>()) });
        }

        // SAFETY: 字符串、选项与输入缓冲都活到调用返回（core 在调用内拷贝）；
        // event_trampoline::<F> 与 user_ptr 配对，user_ptr 由返回的 RunHandle 持有到 join 之后。
        let handle = unsafe {
            match &frame_call {
                Some((call, frame, bindings)) => call(
                    graph.as_ptr(),
                    &options,
                    frame.raw(),
                    bindings.as_ptr(),
                    Some(event_trampoline::<F>),
                    user_ptr,
                ),
                None => (core.run_start)(
                    graph.as_ptr(),
                    &options,
                    Some(event_trampoline::<F>),
                    user_ptr,
                ),
            }
        };
        if handle.is_null() {
            // SAFETY: core 没有接手 user_ptr，这里是唯一的释放点。
            unsafe { drop_user::<F>(user_ptr) };
            return Err(CoreError::NullReturn);
        }
        Ok(RunHandle {
            handle,
            core,
            user: user_ptr,
            drop_user: drop_user::<F>,
            joined: std::sync::Mutex::new(false),
            run_id: spec.run_id.to_string(),
            _frame: frame_call.map(|(_, frame, _)| frame.clone()),
        })
    }

    pub fn run_id(&self) -> &str {
        &self.run_id
    }

    pub fn cancel(&self) {
        // SAFETY: handle 在 Drop（free）之前一直有效；cancel 在 core 侧是原子写，可以与 join 并发。
        unsafe { (self.core.run_cancel)(self.handle) };
    }

    pub fn join(&self) {
        let mut joined = self.joined.lock().unwrap_or_else(|e| e.into_inner());
        if *joined {
            return;
        }
        // SAFETY: handle 在 Drop 之前一直有效；这把锁保证同一个 run 只 join 一次。
        unsafe { (self.core.run_join)(self.handle) };
        *joined = true;
    }
}

impl Drop for RunHandle {
    fn drop(&mut self) {
        // cancel → join → free 的顺序不能变：free 会释放该 run 在结果仓的
        // 全部结果，而工作线程还可能正在往里写。
        self.cancel();
        self.join();
        // SAFETY: join 已返回，core 保证不再回调，也不再碰 user；handle 与 user 都只在这里释放一次。
        unsafe {
            (self.core.run_free)(self.handle);
            (self.drop_user)(self.user);
        }
    }
}

#[cfg(test)]
mod event_tests {
    use super::*;

    fn deliver<F: Fn(&str) + Send + Sync>(callback: &F, event: &CStr) {
        // SAFETY: user 指向的就是 F，event 是 NUL 结尾的字符串，两者都活过这次调用。
        unsafe {
            event_trampoline::<F>(
                event.as_ptr(),
                std::ptr::from_ref(callback).cast_mut().cast(),
            );
        }
    }

    /// 错误信息里带着文件原始字节（这里是 GBK 的「强度」）的事件也要送到，否则订阅方不知道节点失败了。
    #[test]
    fn an_event_with_invalid_utf8_is_still_delivered() {
        let seen = std::sync::Mutex::new(Vec::new());
        let event = c"{\"state\":\"error\",\"message\":\"\xC7\xBF\xB6\xC8\"}";
        deliver(
            &|text: &str| seen.lock().unwrap().push(text.to_owned()),
            event,
        );
        assert_eq!(
            *seen.lock().unwrap(),
            ["{\"state\":\"error\",\"message\":\"\u{1FF}\u{FFFD}\u{FFFD}\"}"]
        );
    }
}

#[cfg(test)]
mod load_contract_tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn rejects_incompatible_versions_before_binding_business_symbols() {
        let fixtures = tempfile::Builder::new()
            .prefix("lyflow-abi-")
            .tempdir()
            .unwrap();
        let (base, patch) = ABI_VERSION.rsplit_once('.').unwrap();
        let next_patch = format!("{base}.{}", patch.parse::<u64>().unwrap() + 1);
        let (major, minor) = base.split_once('.').unwrap();
        let next_minor = format!("{major}.{}.0", minor.parse::<u64>().unwrap() + 1);
        let cases = [
            ("legacy", None, ABI_VERSION),
            ("abi_patch", Some(next_patch.as_str()), ABI_VERSION),
            ("engine_patch", Some(ABI_VERSION), next_patch.as_str()),
            ("abi_minor", Some(next_minor.as_str()), ABI_VERSION),
            ("engine_minor", Some(ABI_VERSION), next_minor.as_str()),
            ("legacy_string", Some("15"), ABI_VERSION),
            ("null_abi", Some(""), ABI_VERSION),
            ("matching", Some(ABI_VERSION), ABI_VERSION),
        ];
        for (name, abi, engine) in cases {
            let abi_export = match abi {
                None => "#[no_mangle] pub extern \"C\" fn lyflow_abi_version() -> u32 { 15 }".to_owned(),
                Some("") => "#[no_mangle] pub extern \"C\" fn lyflow_abi_version_string() -> *const std::ffi::c_char { std::ptr::null() }".to_owned(),
                Some(value) => format!("#[no_mangle] pub extern \"C\" fn lyflow_abi_version_string() -> *const std::ffi::c_char {{ b\"{value}\\0\".as_ptr().cast() }}"),
            };
            let mut source = format!(
                "{abi_export}\n#[no_mangle] pub extern \"C\" fn lyflow_version() -> *const std::ffi::c_char {{ b\"{engine}\\0\".as_ptr().cast() }}"
            );
            if cfg!(windows) && name == "matching" {
                source = source.replace("#[no_mangle] pub extern \"C\" fn lyflow_version()", "#[link(name = \"winmm\")] extern \"system\" { fn timeGetTime() -> u32; }\n#[no_mangle] pub extern \"C\" fn lyflow_version()");
                source = source.replace("{ b\"", "{ let _ = unsafe { timeGetTime() }; b\"");
            }
            let input = fixtures.path().join(format!("{name}.rs"));
            let library = fixtures
                .path()
                .join(format!("{name}.{}", std::env::consts::DLL_EXTENSION));
            std::fs::write(&input, source).unwrap();
            let mut compiler =
                Command::new(std::env::var_os("RUSTC").unwrap_or_else(|| "rustc".into()));
            compiler
                .arg("--crate-type=cdylib")
                .arg("--edition=2021")
                .arg(&input)
                .arg("-o")
                .arg(&library);
            #[cfg(windows)]
            compiler.args(["-C", "target-feature=+crt-static"]);
            let result = compiler.output().unwrap();
            assert!(
                result.status.success(),
                "{name}: {}",
                String::from_utf8_lossy(&result.stderr)
            );
            let error = match Core::load_from(&library) {
                Ok(_) => panic!("incomplete fixture unexpectedly loaded: {name}"),
                Err(error) => error,
            };
            match name {
                "legacy" => assert!(
                    matches!(error, CoreError::MissingSymbol("lyflow_abi_version_string")),
                    "{error}"
                ),
                "matching" | "abi_patch" | "engine_patch" => assert!(
                    matches!(error, CoreError::MissingSymbol("lyflow_source_revision")),
                    "{name}: {error}"
                ),
                _ => assert!(
                    matches!(error, CoreError::VersionMismatch { .. }),
                    "{name}: {error}"
                ),
            }
            std::fs::remove_file(&library).expect("failed loads must release the DLL handle");
        }
    }
}

#[cfg(test)]
mod injected_input_tests {
    use super::*;

    #[test]
    fn injected_channels_must_match_the_point_count() {
        // (xyz, intensity, normals, rgb) 的长度，以及报错里应点名的通道；None 为合法。
        let cases = [
            ((6, 0, 0, 0), None),
            ((6, 2, 6, 6), None),
            ((0, 0, 0, 0), None),
            ((6, 1, 0, 0), Some("intensity")),
            ((6, 0, 3, 0), Some("normals")),
            ((6, 0, 0, 5), Some("rgb")),
            ((6, 3, 0, 0), Some("intensity")),
            ((0, 1, 0, 0), Some("intensity")),
            ((7, 0, 0, 0), Some("xyz")),
        ];
        for ((xyz, intensity, normals, rgb), broken) in cases {
            let cloud = RunInput {
                node_id: "scan".into(),
                port: "cloud".into(),
                xyz: vec![0.0; xyz],
                intensity: vec![0.0; intensity],
                normals: vec![0.0; normals],
                rgb: vec![0; rgb],
            };
            let profile = RunProfileInput {
                node_id: cloud.node_id.clone(),
                port: cloud.port.clone(),
                xyz: cloud.xyz.clone(),
                intensity: cloud.intensity.clone(),
                normals: cloud.normals.clone(),
                rgb: cloud.rgb.clone(),
                descriptor_json: "{}".into(),
                validity: vec![1; xyz / 3],
                source_indices: vec![0; xyz / 3],
                retained: None,
            };
            let clouds = [cloud];
            for result in [
                RawInputs::new(&clouds, &[]).map(|_| ()),
                RawInputs::with_profiles(&clouds, &[], &[]).map(|_| ()),
                RawInputs::with_profiles(&[], &[], &[profile]).map(|_| ()),
            ] {
                match (result, broken) {
                    (Ok(()), None) => {}
                    (Err(CoreError::Operation(message)), Some(channel)) => assert!(
                        ["scan", "cloud", channel]
                            .iter()
                            .all(|part| message.contains(part)),
                        "{message}"
                    ),
                    (result, _) => {
                        panic!("{xyz}/{intensity}/{normals}/{rgb}: {result:?}, expected {broken:?}")
                    }
                }
            }
        }
    }
}
