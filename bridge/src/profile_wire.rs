//! 二进制载荷共用的编码 helper，以及 Profile 的 LYPR 载荷（docs/profile-host-protocol.md）。
//! CLI 与桌面都要用，所以不放在只在 host feature 下编译的 execution.rs 里。

use crate::core_ffi::{LYPR_METADATA_MAX_BYTES, ProfileView};

// 二进制载荷（点云、张量、索引、图像、Profile）都按本机内存布局整段拷出，约定是小端。
#[cfg(not(target_endian = "little"))]
compile_error!("二进制载荷按本机字节序整段写出，桥接层只支持小端平台");

/// 没有填充字节、任意位模式都合法的原生数值类型。
pub(crate) trait Plain: Copy {}
impl Plain for f32 {}
impl Plain for i32 {}
impl Plain for i64 {}
impl Plain for u32 {}

/// 数值切片 → 小端字节，整段拷贝。逐个 `to_le_bytes` 在 debug 构建里是一百万次未内联的调用，
/// 3D 视图「事件到渲染」的延迟有一大半花在那上面。
pub(crate) fn append_le<T: Plain>(out: &mut Vec<u8>, values: &[T]) {
    // SAFETY: Plain 只为没有填充字节的原生数值实现，切片的每个字节都已初始化，长度按 size_of_val 算；
    // 小端平台上（见上面的 compile_error）内存布局就是要写出的字节序。
    let bytes = unsafe {
        std::slice::from_raw_parts(values.as_ptr().cast::<u8>(), std::mem::size_of_val(values))
    };
    out.extend_from_slice(bytes);
}

/// 补零到 4 字节对齐。
fn pad(out: &mut Vec<u8>) {
    out.resize((out.len() + 3) & !3, 0);
}

pub fn encode_profile(view: &ProfileView) -> Result<Vec<u8>, String> {
    let descriptor: serde_json::Value =
        serde_json::from_str(view.descriptor_json()).map_err(|e| e.to_string())?;
    let metadata = serde_json::to_vec(
        &serde_json::json!({"descriptor":descriptor,"cloudId":view.cloud_id().to_string()}),
    )
    .map_err(|e| e.to_string())?;
    // 读取方（lyflow-client、编辑器）按同一上限拒收，写出去也没人能读
    if metadata.len() > LYPR_METADATA_MAX_BYTES {
        return Err(format!(
            "Profile 元数据 {} 字节，超过 LYPR 上限 {LYPR_METADATA_MAX_BYTES} 字节",
            metadata.len()
        ));
    }
    let mut out = Vec::new();
    append_le(
        &mut out,
        &[
            0x5250594cu32,
            1,
            view.point_count(),
            view.total_points(),
            view.offset(),
            view.flags(),
            metadata.len() as u32,
            0,
        ],
    );
    out.extend_from_slice(&metadata);
    pad(&mut out);
    for channel in [view.xyz(), view.intensity(), view.normals()] {
        append_le(&mut out, channel);
    }
    out.extend_from_slice(view.rgb());
    pad(&mut out);
    out.extend_from_slice(view.validity());
    pad(&mut out);
    append_le(&mut out, view.source_indices());
    Ok(out)
}
