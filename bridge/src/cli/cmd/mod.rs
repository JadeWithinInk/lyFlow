mod diff;
mod dump;
mod import;
mod info;
mod manifest;
#[cfg(feature = "mcp")]
mod mcp;
mod migrate;
mod params;
mod plan;
mod python;
mod render;
mod run;
mod samples;
mod sweep;
mod validate;

pub(crate) use diff::{cmd_diff, defaults_by_op, diff_docs, render_diff};
pub(crate) use dump::cmd_dump;
pub(crate) use import::cmd_import;
pub(crate) use info::cmd_info;
#[cfg(feature = "mcp")]
pub(crate) use info::core_info;
pub(crate) use manifest::cmd_manifest;
#[cfg(feature = "mcp")]
pub(crate) use mcp::cmd_mcp;
pub(crate) use migrate::cmd_migrate;
pub(crate) use params::cmd_params;
#[cfg(feature = "mcp")]
pub(crate) use params::param_row;
pub(crate) use plan::cmd_plan;
pub(crate) use python::{cmd_python, report_python_problems};
pub(crate) use render::cmd_render;
pub(crate) use run::cmd_run;
pub(crate) use samples::cmd_samples;
pub(crate) use sweep::{cmd_sweep, component_count, parse_axis};
pub(crate) use validate::{
    MAX_EXPLAINED, cmd_validate, diagnostics_of, explain_diagnostics, explain_line, has_errors,
    input_diagnostics,
};
