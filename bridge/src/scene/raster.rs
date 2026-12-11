//! SVG → PNG（resvg）。文字用系统字体：缺字体时文字画不出来，`fonts_available` 如实报告，不随包带字体。

use std::sync::{Arc, OnceLock};

use base64::Engine;
use resvg::tiny_skia::{Color, IntSize, Pixmap, Transform};
use resvg::usvg::{self, fontdb};

fn fonts() -> &'static Arc<fontdb::Database> {
    static FONTS: OnceLock<Arc<fontdb::Database>> = OnceLock::new();
    FONTS.get_or_init(|| {
        let mut db = fontdb::Database::new();
        db.load_system_fonts();
        Arc::new(db)
    })
}

fn resolver() -> &'static usvg::FontdbResolver {
    static RESOLVER: OnceLock<usvg::FontdbResolver> = OnceLock::new();
    RESOLVER.get_or_init(|| usvg::FontdbResolver::new(|| fonts().clone()))
}

/// 系统里有没有可用的字体。没有时 PNG 里不会有文字（SVG 里仍在）。
pub(crate) fn fonts_available() -> bool {
    !fonts().is_empty()
}

/// 白底栅格化，尺寸取 SVG 根元素的 width/height。
pub(crate) fn png(svg: &str) -> Result<Vec<u8>, String> {
    let resolvers = usvg::Resolvers {
        font: resolver(),
        ..usvg::Resolvers::default()
    };
    let tree = usvg::Tree::from_str(svg, &usvg::Options::default(), &resolvers)
        .map_err(|e| format!("SVG 解析失败：{e}"))?;
    let size = tree.size().to_int_size();
    let mut pixmap = Pixmap::new(size.width(), size.height())
        .ok_or_else(|| format!("图像尺寸不可用：{}×{}", size.width(), size.height()))?;
    pixmap.fill(Color::WHITE);
    resvg::render(&tree, Transform::default(), &mut pixmap.as_mut());
    pixmap
        .encode_png()
        .map_err(|e| format!("PNG 编码失败：{e}"))
}

/// 8 位灰度 / RGB / RGBA 像素编成 PNG 的 data URL，给 SceneSpec 的 image 图层用。
pub(crate) fn data_url(
    width: u32,
    height: u32,
    channels: u32,
    bytes: &[u8],
) -> Result<String, String> {
    let size = IntSize::from_wh(width, height).ok_or("图像尺寸为 0")?;
    let mut rgba = Vec::with_capacity(width as usize * height as usize * 4);
    for px in bytes.chunks_exact(channels as usize) {
        match channels {
            1 => rgba.extend_from_slice(&[px[0], px[0], px[0], 255]),
            3 => rgba.extend_from_slice(&[px[0], px[1], px[2], 255]),
            // RGBA 按不透明处理：显示的是像素值，不是合成效果
            4 => rgba.extend_from_slice(&[px[0], px[1], px[2], 255]),
            n => return Err(format!("只画 1 / 3 / 4 通道的图像，这张是 {n} 通道")),
        }
    }
    let png = Pixmap::from_vec(rgba, size)
        .ok_or("像素数与尺寸不符")?
        .encode_png()
        .map_err(|e| format!("PNG 编码失败：{e}"))?;
    Ok(format!("data:image/png;base64,{}", base64(&png)))
}

pub(crate) fn base64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
