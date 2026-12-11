//! 按 ECMAScript 的规则写数字：配方规格摘要的规范形与 SceneSpec 渲染出的 SVG 都靠它与 JS 侧逐字一致。

/// `String(x)`：最短往返的十进制，指数在 [-7, 21) 之外才写成 `1e+21` 的形式。
pub(crate) fn js_num(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if x == 0.0 {
        return "0".into();
    }
    let sci = format!("{:e}", x.abs());
    let (mantissa, exp) = sci.split_once('e').unwrap_or((&sci, "0"));
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
    let k = digits.len() as i32;
    let n = exp.parse::<i32>().unwrap_or(0) + 1;
    let mut s = String::new();
    if x < 0.0 {
        s.push('-');
    }
    if k <= n && n <= 21 {
        s += &digits;
        s += &"0".repeat((n - k) as usize);
    } else if 0 < n && n <= 21 {
        s += &digits[..n as usize];
        s.push('.');
        s += &digits[n as usize..];
    } else if -6 < n && n <= 0 {
        s += "0.";
        s += &"0".repeat((-n) as usize);
        s += &digits;
    } else {
        s += &digits[..1];
        if k > 1 {
            s.push('.');
            s += &digits[1..];
        }
        let e = n - 1;
        s += &format!("e{}{}", if e >= 0 { '+' } else { '-' }, e.abs());
    }
    s
}

/// `Number(x.toPrecision(p))`：按精确值舍入到 p 位有效数字，正好一半时取绝对值大的那个（JS 的规则；
/// Rust 的格式化在这里取偶）。
pub(crate) fn to_precision(x: f64, p: usize) -> f64 {
    if !x.is_finite() || x == 0.0 || p == 0 {
        return x;
    }
    let a = x.abs();
    // 双精度的精确十进制展开不超过 767 位有效数字
    let exact = format!("{a:.800e}");
    let (mantissa, exp) = exact.split_once('e').unwrap_or((&exact, "0"));
    let digits: Vec<u8> = mantissa.bytes().filter(|b| *b != b'.').collect();
    let tie = digits[p] == b'5' && digits[p + 1..].iter().all(|d| *d == b'0');
    let rounded: f64 = if tie {
        let mut exp: i32 = exp.parse().unwrap_or(0);
        let mut head = digits[..p].to_vec();
        let mut i = p;
        loop {
            if i == 0 {
                head.insert(0, b'1');
                head.pop();
                exp += 1;
                break;
            }
            i -= 1;
            if head[i] == b'9' {
                head[i] = b'0';
            } else {
                head[i] += 1;
                break;
            }
        }
        let text = String::from_utf8_lossy(&head);
        format!("{text}e{}", exp - (p as i32 - 1))
            .parse()
            .unwrap_or(a)
    } else {
        format!("{:.*e}", p - 1, a).parse().unwrap_or(a)
    };
    rounded.copysign(x)
}
