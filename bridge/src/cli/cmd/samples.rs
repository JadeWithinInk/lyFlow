use crate::cli::*;

pub(crate) fn cmd_samples(parsed: &Parsed, out: &Sink, err: &Sink) -> i32 {
    match eval::collect_samples(parsed, err) {
        Ok(samples) => {
            for s in eval::samples_jsonl(&samples).lines() {
                line(out, s);
            }
            EXIT_OK
        }
        Err(e) => {
            line(err, &e);
            EXIT_USAGE
        }
    }
}
