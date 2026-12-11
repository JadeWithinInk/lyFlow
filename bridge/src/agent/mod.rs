//! MCP 工具层（ADR-0033）：与协议无关的工具注册表、会话状态与各工具的实现，`server` 把它接到 rmcp 上。
//! 工具直接调 bridge 的装载、校验、执行与快照实现，不起子进程、不经 HTTP。

mod artifacts;
mod batch;
mod catalog;
mod evaluations;
mod experiments;
mod graph;
mod graph_tools;
mod inspect;
mod invoke;
mod picture;
mod registry;
mod resources;
mod run;
mod server;
mod session;
mod summary;
#[cfg(test)]
mod tests;
mod tuning;
mod visual;

pub(crate) use server::serve_stdio;
pub(crate) use session::{Session, work_dir_from_env};
