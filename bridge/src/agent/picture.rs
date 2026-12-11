//! 出图要用的图像像素：LYIM 载荷（快照里的 `.lyim`）或进程内运行的图像视图，拉伸成 8 位后给 SceneSpec 的 image 图层。

use crate::core_ffi::ImageView;

const HEADER_BYTES: usize = 48;
const MAGIC: u32 = 0x4D49_594C;

/// 一级图像的全部行，逐通道转成 f64。
pub(crate) struct Raster {
    pub width: u32,
    pub height: u32,
    pub channels: u32,
    /// 每通道字节数：1 = u8，2 = u16，4 = f32
    pub depth: u32,
    pub level: u32,
    pub full_width: u32,
    pub full_height: u32,
    pub values: Vec<f64>,
}

fn values_of(
    pixels: &[u8],
    width: u32,
    rows: u32,
    channels: u32,
    depth: u32,
    row_bytes: usize,
) -> Result<Vec<f64>, String> {
    let per_row = (width * channels) as usize;
    let d = depth as usize;
    if !matches!(depth, 1 | 2 | 4) {
        return Err(format!("图像的位深不认识（{depth}）"));
    }
    if row_bytes < per_row * d || pixels.len() < rows as usize * row_bytes {
        return Err("图像像素被截断".into());
    }
    let mut out = Vec::with_capacity(per_row * rows as usize);
    for r in 0..rows as usize {
        let row = &pixels[r * row_bytes..r * row_bytes + per_row * d];
        out.extend(row.chunks_exact(d).map(|b| match d {
            1 => f64::from(b[0]),
            2 => f64::from(u16::from_le_bytes([b[0], b[1]])),
            _ => f64::from(f32::from_le_bytes([b[0], b[1], b[2], b[3]])),
        }));
    }
    Ok(out)
}

impl Raster {
    /// 一个完整的 LYIM 载荷（全部行）。
    pub(crate) fn decode(bytes: &[u8]) -> Result<Raster, String> {
        if bytes.len() < HEADER_BYTES {
            return Err(format!("图像载荷太短（{} 字节）", bytes.len()));
        }
        let u = |i: usize| u32::from_le_bytes(bytes[i * 4..i * 4 + 4].try_into().unwrap_or([0; 4]));
        if u(0) != MAGIC {
            return Err(format!("图像载荷的 magic 不对（0x{:x}）", u(0)));
        }
        let (width, height, channels, depth) = (u(1), u(2), u(3), u(4));
        if u(8) != 0 || u(9) != height {
            return Err("快照里的图像载荷不完整".into());
        }
        let values = values_of(
            &bytes[HEADER_BYTES..],
            width,
            height,
            channels,
            depth,
            u(10) as usize,
        )?;
        Ok(Raster {
            width,
            height,
            channels,
            depth,
            level: u(5),
            full_width: u(6),
            full_height: u(7),
            values,
        })
    }

    pub(crate) fn of_view(view: &ImageView) -> Result<Raster, String> {
        Ok(Raster {
            width: view.width(),
            height: view.height(),
            channels: view.channels(),
            depth: view.depth(),
            level: view.level(),
            full_width: view.full_width(),
            full_height: view.full_height(),
            values: values_of(
                view.pixels(),
                view.width(),
                view.row_count(),
                view.channels(),
                view.depth(),
                view.row_bytes() as usize,
            )?,
        })
    }

    /// 裁出 `[x0, y0, width, height]`（本级像素）。
    pub(crate) fn crop(&self, x0: u32, y0: u32, width: u32, height: u32) -> Raster {
        let c = self.channels as usize;
        let mut values = Vec::with_capacity((width * height) as usize * c);
        for y in y0..y0 + height {
            let start = ((y * self.width + x0) as usize) * c;
            values.extend_from_slice(&self.values[start..start + width as usize * c]);
        }
        Raster {
            width,
            height,
            values,
            ..*self
        }
    }

    pub(crate) fn depth_name(&self) -> &'static str {
        match self.depth {
            1 => "u8",
            2 => "u16",
            _ => "f32",
        }
    }
}

/// 8 位的显示用图像。
pub(crate) struct Picture {
    pub width: u32,
    pub height: u32,
    pub channels: u32,
    pub bytes: Vec<u8>,
    /// 转 8 位用的范围：u8 是 [0, 255]，u16 / f32 按这张图的有限值拉伸，或用调用方给的范围。
    pub range: [f64; 2],
}

/// 长边不超过 maxEdge 的最小级别（与 core 的缩小同一个取整：向上取整）。
pub(crate) fn level_to_fit(width: u32, height: u32, max_edge: u32) -> u32 {
    let mut level = 0;
    while level < 30 && width.max(height).div_ceil(1 << level) > max_edge {
        level += 1;
    }
    level
}

impl Picture {
    /// 拉伸到 8 位；超过 `max_edge` 时再按最近邻抽稀。
    pub(crate) fn of(
        raster: &Raster,
        max_edge: u32,
        fixed: Option<[f64; 2]>,
    ) -> Result<Picture, String> {
        let (mut lo, mut hi) = (0.0, 255.0);
        if raster.depth != 1 {
            lo = f64::INFINITY;
            hi = f64::NEG_INFINITY;
            for v in raster.values.iter().filter(|v| v.is_finite()) {
                lo = lo.min(*v);
                hi = hi.max(*v);
            }
            if hi <= lo {
                (lo, hi) = (0.0, 1.0);
            }
        }
        if let Some([a, b]) = fixed {
            if !a.is_finite() || !b.is_finite() || b <= a {
                return Err("imageRange 不合法：要两个有限数且后者更大".into());
            }
            (lo, hi) = (a, b);
        }
        let (w0, h0, c) = (raster.width, raster.height, raster.channels as usize);
        let step = w0.max(h0).div_ceil(max_edge).max(1);
        let (w, h) = (w0.div_ceil(step), h0.div_ceil(step));
        let span = hi - lo;
        let mut bytes = Vec::with_capacity((w * h) as usize * c);
        for y in 0..h {
            for x in 0..w {
                let src = ((y * step * w0 + x * step) as usize) * c;
                bytes.extend(raster.values[src..src + c].iter().map(|v| {
                    if v.is_finite() {
                        (((v - lo) / span).clamp(0.0, 1.0) * 255.0).round() as u8
                    } else {
                        0
                    }
                }));
            }
        }
        Ok(Picture {
            width: w,
            height: h,
            channels: raster.channels,
            bytes,
            range: [lo, hi],
        })
    }

    pub(crate) fn step(raster: &Raster, max_edge: u32) -> u32 {
        raster.width.max(raster.height).div_ceil(max_edge).max(1)
    }

    pub(crate) fn data_url(&self) -> Result<String, String> {
        crate::scene::raster::data_url(self.width, self.height, self.channels, &self.bytes)
    }
}
