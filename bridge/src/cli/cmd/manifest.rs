use crate::cli::*;

pub(crate) fn cmd_manifest(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    let core = match core_ffi::core() {
        Ok(c) => c,
        Err(e) => return fail(err, &e, EXIT_FAILED),
    };
    if parsed.has("check") {
        let problems = match core.manifest_problems() {
            Ok(p) => p,
            Err(e) => return fail(err, &e.to_string(), EXIT_FAILED),
        };
        json_line(out, &json!({ "problems": problems }));
        if problems.is_empty() {
            line(err, "算子描述自检干净");
            return EXIT_OK;
        }
        for p in &problems {
            line(err, &format!("  - {p}"));
        }
        return EXIT_INVALID;
    }
    match core.manifest_json() {
        // core 那份是缩进过的，压成一行才对得上「stdout 是 JSON Lines」
        Ok(raw) => match core_ffi::parse_core_json::<Value>(&raw, " manifest ") {
            Ok(v) => {
                json_line(out, &v);
                EXIT_OK
            }
            Err(e) => fail(err, &e, EXIT_FAILED),
        },
        Err(e) => fail(err, &e.to_string(), EXIT_FAILED),
    }
}
